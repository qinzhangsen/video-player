/// <reference lib="webworker" />

import { TransportFactory } from '../transport/TransportFactory';
import { createDemuxer } from '../demuxer/DemuxerFactory';
import type { TransportWorkerInbound, TransportWorkerOutbound } from '../shared/messages';
import type { ITransport } from '../transport/ITransport';
import type { IDemuxer } from '../demuxer/IDemuxer';
import type { AudioPacket, VideoPacket } from '../shared/media';

declare const self: DedicatedWorkerGlobalScope;

let transport: ITransport | null = null;
let demuxer: IDemuxer | null = null;

function post(msg: TransportWorkerOutbound, transfer?: Transferable[]): void {
  self.postMessage(msg, transfer ?? []);
}

self.onmessage = async (e: MessageEvent<TransportWorkerInbound>) => {
  const msg = e.data;
  try {
    switch (msg.type) {
      case 'init': {
        await init(msg.opts);
        break;
      }
      case 'reset': {
        demuxer?.reset();
        transport?.close('reset');
        transport = null;
        demuxer = null;
        break;
      }
      case 'close': {
        transport?.close('client-close');
        transport = null;
        demuxer = null;
        break;
      }
    }
  } catch (err) {
    post({
      type: 'error',
      code: 'WORKER_INTERNAL',
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

async function init(opts: Parameters<typeof TransportFactory.create>[0]): Promise<void> {
  console.log('[transport worker] init with opts:', opts);
  transport = TransportFactory.create(opts);
  demuxer = createDemuxer(opts.protocol);
  console.log('[transport worker] demuxer created:', demuxer?.type, 'instance:', demuxer);

  transport.on('open', () => {
    console.log('[transport worker] connection opened');
    post({ type: 'open' });
  });

  transport.on('data', (bytes) => {
    console.log(`[transport worker] received data: ${bytes.byteLength} bytes, demuxer exists: ${!!demuxer}`);
    try {
      if (!demuxer) {
        console.error('[transport worker] demuxer is null!');
        return;
      }
      demuxer.feed(bytes);
    } catch (err) {
      console.error('[transport worker] demuxer feed error:', err);
      post({
        type: 'error',
        code: 'DEMUXER_FEED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  transport.on('stats', (stats) => {
    // stats fields are non-transferable; send as-is
    post({ type: 'stats', stats });
  });

  transport.on('error', (err) => {
    post({ type: 'error', code: 'TRANSPORT_ERROR', message: err.message });
  });

  transport.on('close', (c) => post({ type: 'close', reason: c.reason }));

  demuxer.on('videoConfig', (config) => {
    console.log('[transport worker] videoConfig:', config);
    post({ type: 'videoConfig', config });
  });

  demuxer.on('audioConfig', (config) => {
    post({ type: 'audioConfig', config });
  });

  demuxer.on('videoPacket', (packet: VideoPacket) => {
    console.log(`[transport worker] videoPacket: pts=${packet.pts}, size=${packet.data.byteLength}, keyframe=${packet.isKeyFrame}`);
    post(
      { type: 'videoPacket', packet },
      [packet.data],
    );
  });

  demuxer.on('audioPacket', (packet: AudioPacket) => {
    post(
      { type: 'audioPacket', packet },
      [packet.data],
    );
  });

  demuxer.on('error', (err) => {
    console.error('[transport worker] demuxer error event:', err.message);
    post({ type: 'error', code: 'DEMUXER_ERROR', message: err.message });
  });

  await transport.connect();
}