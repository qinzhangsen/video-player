/// <reference lib="webworker" />

import { WebCodecsDecoder } from '../decoder/WebCodecsDecoder';
import type { IDecoder } from '../decoder/IDecoder';
import type { DecoderWorkerInbound, DecoderWorkerOutbound } from '../shared/messages';
import type { VideoConfig, VideoPacket } from '../shared/media';

declare const self: DedicatedWorkerGlobalScope;

const decoders = new Map<string, IDecoder>();
const configuring = new Set<string>();
const pendingPackets = new Map<string, VideoPacket[]>();

function post(msg: DecoderWorkerOutbound, transfer?: Transferable[]): void {
  self.postMessage(msg, transfer ?? []);
}

self.onmessage = async (e: MessageEvent<DecoderWorkerInbound>) => {
  const msg = e.data;
  try {
    switch (msg.type) {
      case 'configure': {
        await configure(msg.slotId, msg.config);
        break;
      }
      case 'decode': {
        if (configuring.has(msg.slotId)) {
          const queue = pendingPackets.get(msg.slotId) ?? [];
          queue.push(msg.packet);
          pendingPackets.set(msg.slotId, queue);
        } else {
          decode(msg.slotId, msg.packet);
        }
        break;
      }
      case 'flush': {
        await decoders.get(msg.slotId)?.flush();
        break;
      }
      case 'reset': {
        const d = decoders.get(msg.slotId);
        d?.reset();
        d?.close();
        decoders.delete(msg.slotId);
        configuring.delete(msg.slotId);
        pendingPackets.delete(msg.slotId);
        break;
      }
      case 'close': {
        const d = decoders.get(msg.slotId);
        d?.close();
        decoders.delete(msg.slotId);
        configuring.delete(msg.slotId);
        pendingPackets.delete(msg.slotId);
        break;
      }
    }
  } catch (err) {
    post({
      type: 'error',
      slotId: 'slotId' in msg ? msg.slotId : 'unknown',
      code: 'WORKER_INTERNAL',
      fatal: true,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

async function configure(slotId: string, config: VideoConfig): Promise<void> {
  console.log(`[decoder worker ${slotId}] configuring:`, config);
  configuring.add(slotId);
  let dec = decoders.get(slotId);
  if (!dec) {
    dec = new WebCodecsDecoder();
    wireDecoder(slotId, dec);
    decoders.set(slotId, dec);
  }
  try {
    await dec.configure(config);
    console.log(`[decoder worker ${slotId}] configured, backend: ${dec.backend}`);
    post({ type: 'configured', slotId, backend: dec.backend });
  } finally {
    configuring.delete(slotId);
  }

  const queued = pendingPackets.get(slotId);
  pendingPackets.delete(slotId);
  if (queued) {
    for (const packet of queued) decode(slotId, packet);
  }
}

function decode(slotId: string, packet: VideoPacket): void {
  const dec = decoders.get(slotId);
  if (!dec) return;
  dec.decode(packet);
}

function wireDecoder(slotId: string, dec: IDecoder): void {
  dec.on('frame', (frame) => {
    // VideoFrame is Transferable — main thread takes ownership and must close()
    post(
      { type: 'frame', slotId, frame, pts: frame.timestamp / 1000, dur: 0 },
      [frame],
    );
  });

  dec.on('stats', (stats) => {
    post({
      type: 'stats',
      slotId,
      fps: stats.fps,
      dropped: stats.dropped,
      decodeLatencyMs: stats.decodeLatencyMs,
    });
  });

  dec.on('error', (e) => {
    post({ type: 'error', slotId, code: e.code, fatal: e.fatal, message: e.message });
  });
}