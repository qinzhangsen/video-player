/// <reference lib="webworker" />

/** 解码 Worker：隔离 WebCodecs/FFmpeg-WASM 的 CPU 工作，主线程只接收可渲染帧。 */

import { WebCodecsDecoder } from '../decoder/WebCodecsDecoder';
import { WasmDecoder } from '../decoder/WasmDecoder';
import { WasmAudioDecoder } from '../decoder/WasmAudioDecoder';
import { WasmDecoder as WasmVideoDecoder } from '../decoder/WasmDecoder';
import type { IDecoder, WorkerDecoderMode } from '../decoder/IDecoder';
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
        await configure(msg.playerId, msg.config, msg.mode, msg.assets);
        break;
      }
      case 'decode': {
        if (configuring.has(msg.playerId)) {
          enqueuePendingVideo(msg.playerId, msg.packet);
        } else {
          decode(msg.playerId, msg.packet);
        }
        break;
      }
      case 'configureAudio': {
        await configureAudio(msg.playerId, msg.config, msg.outputSampleRate, msg.assets);
        break;
      }
      case 'decodeAudio': {
        if (audioConfiguring.has(msg.playerId)) {
          enqueuePendingAudio(msg.playerId, msg.packet);
        } else {
          audioDecoders.get(msg.playerId)?.decode(msg.packet);
        }
        break;
      }
      case 'flush': {
        await decoders.get(msg.playerId)?.flush();
        break;
      }
      case 'reset': {
        const d = decoders.get(msg.playerId);
        d?.reset();
        d?.close();
        decoders.delete(msg.playerId);
        configuring.delete(msg.playerId);
        pendingPackets.delete(msg.playerId);
        pendingVideoNeedsKeyframe.delete(msg.playerId);
        disposeAudio(msg.playerId);
        break;
      }
      case 'close': {
        const d = decoders.get(msg.playerId);
        d?.close();
        decoders.delete(msg.playerId);
        configuring.delete(msg.playerId);
        pendingPackets.delete(msg.playerId);
        pendingVideoNeedsKeyframe.delete(msg.playerId);
        disposeAudio(msg.playerId);
        break;
      }
    }
  } catch (err) {
    post({
      type: 'error',
      playerId: 'playerId' in msg ? msg.playerId : 'unknown',
      code: 'WORKER_INTERNAL',
      fatal: true,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

async function configure(playerId: string, config: VideoConfig, mode: WorkerDecoderMode, assets?: DecoderAssetOptions): Promise<void> {
  // 配置是异步的（WASM 下载/实例化或 WebCodecs configure），期间先缓存收到的包。
  configuring.add(playerId);
  let dec = decoders.get(playerId);
  if (!dec) {
    dec = await createDecoder(config, mode, assets);
    // configuring 期间可能收到 close/reset，实例已被清理，这个 decoder 成了孤儿，
    // 必须立即关闭，不能再写回 decoders，否则永远不会被 close（硬件解码会话/内存泄漏）。
    if (!configuring.has(playerId)) {
      dec.close();
      return;
    }
    wireDecoder(playerId, dec);
    decoders.set(playerId, dec);
  }
  try {
    await dec.configure(config);
    // dec.configure() 同样是异步的，await 期间也可能被 close/reset。
    if (!configuring.has(playerId)) {
      dec.close();
      decoders.delete(playerId);
      return;
    }
    post({ type: 'configured', playerId, backend: dec.backend });
  } finally {
    configuring.delete(playerId);
  }

  const queued = pendingPackets.get(playerId);
  pendingPackets.delete(playerId);
  pendingVideoNeedsKeyframe.delete(playerId);
  if (queued) {
    for (const packet of queued) decode(playerId, packet);
  }
}

function enqueuePendingVideo(playerId: string, packet: VideoPacket): void {
  if (pendingVideoNeedsKeyframe.has(playerId)) {
    if (!packet.isKeyFrame) return;
    pendingVideoNeedsKeyframe.delete(playerId);
  }

  const queue = pendingPackets.get(playerId) ?? [];
  queue.push(packet);
  pendingPackets.set(playerId, queue);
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
    pendingVideoNeedsKeyframe.add(playerId);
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

function enqueuePendingAudio(playerId: string, packet: AudioPacket): void {
  const queue = pendingAudioPackets.get(playerId) ?? [];
  queue.push(packet);
  pendingAudioPackets.set(playerId, queue);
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
  playerId: string,
  config: AudioConfig,
  outputSampleRate: number | undefined,
  assets?: DecoderAssetOptions,
): Promise<void> {
  audioConfiguring.add(playerId);
  let decoder = audioDecoders.get(playerId);
  if (!decoder) {
    decoder = new WasmAudioDecoder({
      assets,
      module: decoders.get(playerId) instanceof WasmVideoDecoder
        ? (decoders.get(playerId) as WasmVideoDecoder).getWasmModule() ?? undefined
        : undefined,
      onAudio: (frame) => {
        post({
          type: 'audioPcm',
          playerId,
          pts: frame.pts,
          sampleRate: frame.sampleRate,
          channels: frame.channels,
          planes: frame.planes,
        }, frame.planes);
      },
      onError: (error) => {
        post({ type: 'error', playerId, code: 'AUDIO_WASM_DECODE', fatal: false, message: error.message });
      },
    });
    audioDecoders.set(playerId, decoder);
  }
  try {
    await decoder.configure(config, outputSampleRate);
  } finally {
    audioConfiguring.delete(playerId);
  }
  if (audioDecoders.get(playerId) !== decoder) {
    decoder.close();
    return;
  }
  const queued = pendingAudioPackets.get(playerId);
  pendingAudioPackets.delete(playerId);
  if (queued) {
    for (const packet of queued) decoder.decode(packet);
  }
}

function disposeAudio(playerId: string): void {
  audioConfiguring.delete(playerId);
  pendingAudioPackets.delete(playerId);
  const decoder = audioDecoders.get(playerId);
  audioDecoders.delete(playerId);
  decoder?.close();
}

async function createDecoder(config: VideoConfig, mode: WorkerDecoderMode, assets?: DecoderAssetOptions): Promise<IDecoder> {
  // software 是显式强制软解；auto/hardware 先探测并创建 WebCodecs。
  if (mode === 'software') {
    const decoder = new WasmDecoder(assets);
    await decoder.configure(config);
    return decoder;
  }

  const decoder = new WebCodecsDecoder(mode === 'webcodecs-sw' ? 'webcodecs-sw' : 'webcodecs-hw');
  try {
    await decoder.configure(config);
    if (mode === 'webcodecs-sw') {
      if (decoder.backend !== mode) throw new Error(`Software WebCodecs is not supported for ${config.codec}`);
      return decoder;
    }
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
    if (mode !== 'auto') throw error;
    console.warn(
      `[decoder] WebCodecs rejected ${config.codec} ${config.codedWidth}x${config.codedHeight}; falling back to FFmpeg-WASM`,
      error,
    );
    const fallback = new WasmDecoder(assets);
    await fallback.configure(config);
    return fallback;
  }
}

function decode(playerId: string, packet: VideoPacket): void {
  const dec = decoders.get(playerId);
  if (!dec) return;
  dec.decode(packet);
}

function wireDecoder(playerId: string, dec: IDecoder): void {
  dec.on('frame', (frame) => {
    // VideoFrame 可转移；主线程接管所有权后必须调用 close()。
    post(
      { type: 'frame', playerId, frame, pts: frame.timestamp / 1000, dur: 0 },
      [frame],
    );
  });

  dec.on('stats', (stats) => {
    post({
      type: 'stats',
      playerId,
      fps: stats.fps,
      dropped: stats.dropped,
    });
  });

  dec.on('error', (e) => {
    post({ type: 'error', playerId, code: e.code, fatal: e.fatal, message: e.message });
  });
}
