/// <reference lib="webworker" />

/** 传输 Worker：负责网络接收、FLV 解复用，并将媒体包转发给主线程。
 *
 * 32 路视频墙下改为共享 Worker：内部按 slotId 维护多路 transport/demuxer，
 * 每条回传消息都带上 slotId，主线程 Hub 据此路由到对应通道。
 */

import { TransportFactory } from '../transport/TransportFactory';
import { createDemuxer } from '../demuxer/DemuxerFactory';
import type { TransportWorkerInbound, TransportWorkerOutbound } from '../shared/messages';
import type { ITransport } from '../transport/ITransport';
import type { IDemuxer } from '../demuxer/IDemuxer';
import type { SourceOptions } from '../shared/protocol';
import type { AudioPacket, VideoPacket } from '../shared/media';

declare const self: DedicatedWorkerGlobalScope;

interface SlotContext {
  transport: ITransport;
  demuxer: IDemuxer;
}

const slots = new Map<string, SlotContext>();

function post(msg: TransportWorkerOutbound, transfer?: Transferable[]): void {
  self.postMessage(msg, transfer ?? []);
}

self.onmessage = async (e: MessageEvent<TransportWorkerInbound>) => {
  const msg = e.data;
  try {
    switch (msg.type) {
      case 'init': {
        await init(msg.slotId, msg.opts);
        break;
      }
      case 'reset': {
        destroySlot(msg.slotId, 'reset');
        break;
      }
      case 'close': {
        destroySlot(msg.slotId, 'client-close');
        break;
      }
    }
  } catch (err) {
    post({
      type: 'error',
      slotId: 'slotId' in msg ? msg.slotId : 'unknown',
      code: 'WORKER_INTERNAL',
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

function destroySlot(slotId: string, reason: string): void {
  const ctx = slots.get(slotId);
  if (!ctx) return;
  ctx.demuxer.reset();
  ctx.transport.close(reason);
  slots.delete(slotId);
}

async function init(slotId: string, opts: SourceOptions): Promise<void> {
  // 同一 slotId 重复 init（例如重连或重绑）先清理旧的一路，避免句柄泄漏与串台。
  destroySlot(slotId, 're-init');

  const transport = TransportFactory.create(opts, slotId);
  const demuxer = createDemuxer(opts.protocol);
  slots.set(slotId, { transport, demuxer });

  transport.on('open', () => {
    post({ type: 'open', slotId });
  });

  transport.on('data', (bytes) => {
    try {
      demuxer.feed(bytes);
    } catch (err) {
      post({
        type: 'error',
        slotId,
        code: 'DEMUXER_FEED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  transport.on('stats', (stats) => {
    post({ type: 'stats', slotId, stats });
  });

  transport.on('error', (err) => {
    post({ type: 'error', slotId, code: 'TRANSPORT_ERROR', message: err.message });
  });

  transport.on('close', (c) => post({ type: 'close', slotId, reason: c.reason }));

  demuxer.on('videoConfig', (config) => {
    post({ type: 'videoConfig', slotId, config });
  });

  demuxer.on('audioConfig', (config) => {
    post({ type: 'audioConfig', slotId, config });
  });

  demuxer.on('videoPacket', (packet: VideoPacket) => {
    post({ type: 'videoPacket', slotId, packet }, [packet.data]);
  });

  demuxer.on('audioPacket', (packet: AudioPacket) => {
    post({ type: 'audioPacket', slotId, packet }, [packet.data]);
  });

  demuxer.on('error', (err) => {
    post({ type: 'error', slotId, code: 'DEMUXER_ERROR', message: err.message });
  });

  await transport.connect();
}