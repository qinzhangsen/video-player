/// <reference lib="webworker" />

/**
 * 共享传输 Worker。
 *
 * - FLV：在 Worker 内解复用为 VideoConfig/VideoPacket/AudioPacket；
 * - 裸 H.264/H.265：剥离每个 WebSocket 消息的私有头后，原样交给主线程 JMuxer；
 * - 每路连接由 slotId 隔离，所有回传消息都携带 slotId。
 */

import { TransportFactory } from '../transport/TransportFactory';
import { createDemuxer } from '../demuxer/DemuxerFactory';
import type { TransportWorkerInbound, TransportWorkerOutbound } from '../shared/messages';
import type { ITransport } from '../transport/ITransport';
import type { IDemuxer } from '../demuxer/IDemuxer';
import { isRawAnnexBProtocol, type SourceOptions } from '../shared/protocol';
import type { AudioPacket, VideoPacket } from '../shared/media';

declare const self: DedicatedWorkerGlobalScope;

interface SlotContext {
  transport: ITransport;
  /** 裸 Annex-B 不需要项目内 Demuxer，因此该字段为空。 */
  demuxer?: IDemuxer;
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
  ctx.demuxer?.reset();
  ctx.transport.close(reason);
  slots.delete(slotId);
}

async function init(slotId: string, opts: SourceOptions): Promise<void> {
  // 同一 slotId 重复 init（例如重连或重绑）先清理旧的一路，避免句柄泄漏与串台。
  destroySlot(slotId, 're-init');

  const transport = TransportFactory.create(opts, slotId);
  const rawAnnexB = isRawAnnexBProtocol(opts.protocol);
  const demuxer = rawAnnexB ? undefined : createDemuxer(opts.protocol);
  slots.set(slotId, { transport, demuxer });

  transport.on('open', () => {
    post({ type: 'open', slotId });
  });

  if (rawAnnexB) {
    bindRawAnnexBTransport(transport, slotId, opts.rawPacketHeaderBytes);
  } else if (demuxer) {
    bindDemuxedTransport(transport, demuxer, slotId);
  }

  transport.on('stats', (stats) => {
    post({ type: 'stats', slotId, stats });
  });

  transport.on('error', (err) => {
    post({ type: 'error', slotId, code: 'TRANSPORT_ERROR', message: err.message });
  });

  transport.on('close', (c) => post({ type: 'close', slotId, reason: c.reason }));

  await transport.connect();
}

/**
 * 裸流消息只做协议层处理，不在 Worker 内解析 NALU。
 *
 * 私有头必须按“每条 WebSocket 二进制消息”剥离，而不能在连续码流中统一跳过一次。
 * 剥离后的 ArrayBuffer 通过 transferable 发送，避免主线程再复制一份视频数据。
 */
function bindRawAnnexBTransport(
  transport: ITransport,
  slotId: string,
  configuredHeaderBytes: number | undefined,
): void {
  const headerBytes = normalizeRawPacketHeaderBytes(configuredHeaderBytes);
  transport.on('data', (bytes) => {
    if (bytes.byteLength <= headerBytes) return;
    const payload = bytes.subarray(headerBytes);
    const data = payload.byteOffset === 0 && payload.byteLength === payload.buffer.byteLength
      ? payload.buffer
      : payload.slice().buffer;
    post({ type: 'rawVideoData', slotId, data }, [data]);
  });
}

/** 将 FLV 字节送入解复用器，并转发结构化音视频数据。 */
function bindDemuxedTransport(transport: ITransport, demuxer: IDemuxer, slotId: string): void {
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

  demuxer.on('videoConfig', (config) => post({ type: 'videoConfig', slotId, config }));
  demuxer.on('audioConfig', (config) => post({ type: 'audioConfig', slotId, config }));
  demuxer.on('videoPacket', (packet: VideoPacket) => {
    post({ type: 'videoPacket', slotId, packet }, [packet.data]);
  });
  demuxer.on('audioPacket', (packet: AudioPacket) => {
    post({ type: 'audioPacket', slotId, packet }, [packet.data]);
  });
  demuxer.on('error', (err) => {
    post({ type: 'error', slotId, code: 'DEMUXER_ERROR', message: err.message });
  });
}

/** 规范化私有头长度：未配置或非法时使用设备当前默认值 28。 */
function normalizeRawPacketHeaderBytes(value: number | undefined): number {
  if (value === undefined) return 28;
  if (!Number.isFinite(value) || value < 0) return 28;
  return Math.floor(value);
}
