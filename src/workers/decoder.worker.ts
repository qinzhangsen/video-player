/// <reference lib="webworker" />

/** 解码 Worker：隔离 WebCodecs/FFmpeg-WASM 的 CPU 工作，主线程只接收可渲染帧。 */

import { WebCodecsDecoder } from '../decoder/WebCodecsDecoder';
import { WasmDecoder } from '../decoder/WasmDecoder';
import type { IDecoder } from '../decoder/IDecoder';
import type { DecoderMode } from '../decoder/IDecoder';
import type { DecoderWorkerInbound, DecoderWorkerOutbound } from '../shared/messages';
import type { VideoConfig, VideoPacket } from '../shared/media';
import type { DecoderAssetOptions } from '../shared/protocol';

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
        await configure(msg.slotId, msg.config, msg.mode, msg.assets);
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

async function configure(slotId: string, config: VideoConfig, mode: DecoderMode, assets?: DecoderAssetOptions): Promise<void> {
  // 配置是异步的（WASM 下载/实例化或 WebCodecs configure），期间先缓存收到的包。
  configuring.add(slotId);
  let dec = decoders.get(slotId);
  if (!dec) {
    dec = await createDecoder(config, mode, assets);
    // configuring 期间可能收到 close/reset，slot 已被清理，这个 decoder 成了孤儿，
    // 必须立即关闭，不能再写回 decoders，否则永远不会被 close（硬件解码会话/内存泄漏）。
    if (!configuring.has(slotId)) {
      dec.close();
      return;
    }
    wireDecoder(slotId, dec);
    decoders.set(slotId, dec);
  }
  try {
    await dec.configure(config);
    // dec.configure() 同样是异步的，await 期间也可能被 close/reset。
    if (!configuring.has(slotId)) {
      dec.close();
      decoders.delete(slotId);
      return;
    }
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

async function createDecoder(config: VideoConfig, mode: DecoderMode, assets?: DecoderAssetOptions): Promise<IDecoder> {
  // software 是显式强制软解；auto/hardware 先探测并创建 WebCodecs。
  if (mode === 'software') {
    const decoder = new WasmDecoder(assets);
    await decoder.configure(config);
    return decoder;
  }

  const decoder = new WebCodecsDecoder();
  try {
    await decoder.configure(config);
    if (decoder.backend !== 'webcodecs-hw') {
      decoder.close();
      if (mode === 'hardware') {
        throw new Error(`Hardware WebCodecs is not supported for ${config.codec}`);
      }
      const fallback = new WasmDecoder(assets);
      await fallback.configure(config);
      return fallback;
    }
    return decoder;
  } catch (error) {
    // auto 模式下 WebCodecs 不支持、初始化失败或硬件后端不可用时自动降级 WASM。
    decoder.close();
    if (mode === 'hardware') throw error;
    console.warn(
      `[decoder] WebCodecs rejected ${config.codec} ${config.codedWidth}x${config.codedHeight}; falling back to FFmpeg-WASM`,
      error,
    );
    const fallback = new WasmDecoder(assets);
    await fallback.configure(config);
    return fallback;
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
