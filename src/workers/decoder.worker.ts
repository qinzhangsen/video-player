/// <reference lib="webworker" />

/** 解码 Worker：隔离 WebCodecs/FFmpeg-WASM 的 CPU 工作，主线程只接收可渲染帧。 */

import { WebCodecsDecoder } from '../decoder/WebCodecsDecoder';
import { WasmDecoder } from '../decoder/WasmDecoder';
import { WasmAudioDecoder } from '../decoder/WasmAudioDecoder';
import { WasmDecoder as WasmVideoDecoder } from '../decoder/WasmDecoder';
import type { IDecoder, DecoderMode } from '../decoder/IDecoder';
import type { DecoderWorkerInbound, DecoderWorkerOutbound } from '../shared/messages';
import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '../shared/media';
import type { DecoderAssetOptions } from '../shared/protocol';
import {
  MAX_PENDING_AUDIO_BYTES,
  MAX_PENDING_AUDIO_DURATION_MS,
  MAX_PENDING_AUDIO_PACKETS,
  MAX_PENDING_VIDEO_BYTES,
  MAX_PENDING_VIDEO_DURATION_MS,
  MAX_PENDING_VIDEO_PACKETS,
} from '../shared/defaults';

declare const self: DedicatedWorkerGlobalScope;

const decoders = new Map<string, IDecoder>();
const configuring = new Set<string>();
const pendingPackets = new Map<string, VideoPacket[]>();
const pendingVideoNeedsKeyframe = new Set<string>();
const audioDecoders = new Map<string, WasmAudioDecoder>();
const audioConfiguring = new Set<string>();
const pendingAudioPackets = new Map<string, AudioPacket[]>();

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
          enqueuePendingVideo(msg.slotId, msg.packet);
        } else {
          decode(msg.slotId, msg.packet);
        }
        break;
      }
      case 'configureAudio': {
        await configureAudio(msg.slotId, msg.config, msg.outputSampleRate, msg.assets);
        break;
      }
      case 'decodeAudio': {
        if (audioConfiguring.has(msg.slotId)) {
          enqueuePendingAudio(msg.slotId, msg.packet);
        } else {
          audioDecoders.get(msg.slotId)?.decode(msg.packet);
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
        pendingVideoNeedsKeyframe.delete(msg.slotId);
        disposeAudio(msg.slotId);
        break;
      }
      case 'close': {
        const d = decoders.get(msg.slotId);
        d?.close();
        decoders.delete(msg.slotId);
        configuring.delete(msg.slotId);
        pendingPackets.delete(msg.slotId);
        pendingVideoNeedsKeyframe.delete(msg.slotId);
        disposeAudio(msg.slotId);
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
  pendingVideoNeedsKeyframe.delete(slotId);
  if (queued) {
    for (const packet of queued) decode(slotId, packet);
  }
}

function enqueuePendingVideo(slotId: string, packet: VideoPacket): void {
  if (pendingVideoNeedsKeyframe.has(slotId)) {
    if (!packet.isKeyFrame) return;
    pendingVideoNeedsKeyframe.delete(slotId);
  }

  const queue = pendingPackets.get(slotId) ?? [];
  queue.push(packet);
  pendingPackets.set(slotId, queue);
  if (!videoQueueExceeded(queue)) return;

  let latestKeyframe = -1;
  for (let index = queue.length - 1; index >= 0; index--) {
    if (queue[index]?.isKeyFrame) {
      latestKeyframe = index;
      break;
    }
  }
  if (latestKeyframe < 0) {
    queue.length = 0;
    pendingVideoNeedsKeyframe.add(slotId);
    return;
  }
  if (latestKeyframe > 0) queue.splice(0, latestKeyframe);
  while (queue.length > 1 && videoQueueExceeded(queue)) queue.shift();
  while (queue.length > 0 && !queue[0]?.isKeyFrame) queue.shift();
}

function videoQueueExceeded(queue: VideoPacket[]): boolean {
  if (queue.length > MAX_PENDING_VIDEO_PACKETS) return true;
  let bytes = 0;
  for (const packet of queue) bytes += packet.data.byteLength;
  if (bytes > MAX_PENDING_VIDEO_BYTES) return true;
  const first = queue[0];
  const last = queue[queue.length - 1];
  return Boolean(first && last && last.dts - first.dts > MAX_PENDING_VIDEO_DURATION_MS);
}

function enqueuePendingAudio(slotId: string, packet: AudioPacket): void {
  const queue = pendingAudioPackets.get(slotId) ?? [];
  queue.push(packet);
  pendingAudioPackets.set(slotId, queue);
  let bytes = queue.reduce((total, item) => total + item.data.byteLength, 0);
  while (queue.length > 1) {
    const first = queue[0];
    const last = queue[queue.length - 1];
    const overDuration = Boolean(first && last && last.dts - first.dts > MAX_PENDING_AUDIO_DURATION_MS);
    if (queue.length <= MAX_PENDING_AUDIO_PACKETS && bytes <= MAX_PENDING_AUDIO_BYTES && !overDuration) break;
    bytes -= queue.shift()?.data.byteLength ?? 0;
  }
}

async function configureAudio(
  slotId: string,
  config: AudioConfig,
  outputSampleRate: number | undefined,
  assets?: DecoderAssetOptions,
): Promise<void> {
  audioConfiguring.add(slotId);
  let decoder = audioDecoders.get(slotId);
  if (!decoder) {
    decoder = new WasmAudioDecoder({
      assets,
      module: decoders.get(slotId) instanceof WasmVideoDecoder
        ? (decoders.get(slotId) as WasmVideoDecoder).getWasmModule() ?? undefined
        : undefined,
      onAudio: (frame) => {
        post({
          type: 'audioPcm',
          slotId,
          pts: frame.pts,
          sampleRate: frame.sampleRate,
          channels: frame.channels,
          planes: frame.planes,
        }, frame.planes);
      },
      onError: (error) => {
        post({ type: 'error', slotId, code: 'AUDIO_WASM_DECODE', fatal: false, message: error.message });
      },
    });
    audioDecoders.set(slotId, decoder);
  }
  try {
    await decoder.configure(config, outputSampleRate);
  } finally {
    audioConfiguring.delete(slotId);
  }
  if (audioDecoders.get(slotId) !== decoder) {
    decoder.close();
    return;
  }
  const queued = pendingAudioPackets.get(slotId);
  pendingAudioPackets.delete(slotId);
  if (queued) {
    for (const packet of queued) decoder.decode(packet);
  }
}

function disposeAudio(slotId: string): void {
  audioConfiguring.delete(slotId);
  pendingAudioPackets.delete(slotId);
  const decoder = audioDecoders.get(slotId);
  audioDecoders.delete(slotId);
  decoder?.close();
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
    // VideoFrame 可转移；主线程接管所有权后必须调用 close()。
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
    });
  });

  dec.on('error', (e) => {
    post({ type: 'error', slotId, code: e.code, fatal: e.fatal, message: e.message });
  });
}
