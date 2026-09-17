/**
 * 渲染管线工厂。
 *
 * 职责:
 * - 把 `decoderBackend` 字符串映射到对应的 RenderPipeline 实现。
 * - 提供 autoChoose:按 MSE → WebCodecs HW → WebCodecs SW → WASM 顺序自动选择,
 *   上层可以用 decoderBackend 显式覆盖。
 *
 * 当前实现:
 * - mse → MpegtsRendererPipeline(基于 mpegts.js,自管传输 + MSE)。
 *   原生自研的 MseRendererPipeline + fmp4.ts 保留为内部备选,不再走 'mse' 默认路径。
 *   如果将来需要回退,可以再加一个 'mse-custom' backend。
 * - wasm-ffmpeg → WasmRendererPipeline(canvas + WASM 解码 + WebGL 渲染)
 * - webcodecs-hw/sw → WebCodecsRendererPipeline(canvas + WebCodecs + WebGL 渲染)
 */

import type { DecoderAssetOptions } from '../shared/protocol';
import type { DecoderMode } from '../decoder/IDecoder';
import type { VideoConfig } from '../shared/media';
import mpegts from 'mpegts.js';
import { MpegtsRendererPipeline } from './MpegtsRendererPipeline';
import { WasmRendererPipeline } from './WasmRendererPipeline';
import { WebCodecsRendererPipeline } from './WebCodecsRendererPipeline';
import { WebRtcRendererPipeline } from './WebRtcRendererPipeline';
import { AudioEngine } from '../audio/AudioEngine';
import type { SourceOptions } from '../shared/protocol';
import { type RenderBackend, type RenderPipeline, type RenderTarget } from './types';

export interface CreatePipelineOptions {
  slotId: string;
  backend: RenderBackend | 'auto';
  target: RenderTarget;
  assets?: DecoderAssetOptions;
  /** WebCodecs 专用：auto | hardware | software。 */
  decoderMode?: DecoderMode;
  /** WebCodecs 专用:把 VideoFrame 转给 <video>(jessibuca wcsUseVideoRender) */
  useVideoRender?: boolean;
  /** MSE 直播延迟目标（秒）。 */
  videoBuffer?: number;
  /** 是否为直播流。 */
  isLive?: boolean;
  source?: SourceOptions;
  /** 所有后端共用的音频输出与控制层。 */
  audio?: AudioEngine;
}

export function createRenderPipeline(opts: CreatePipelineOptions): RenderPipeline {
  if (opts.source?.protocol === 'webrtc') {
    return new WebRtcRendererPipeline({
      slotId: opts.slotId,
      audio: opts.audio ?? new AudioEngine(),
      assets: opts.assets,
    });
  }
  if (opts.backend === 'auto') {
    return autoChoose(opts);
  }
  return createByBackend(opts.backend, opts);
}

export function createByBackend(backend: RenderBackend, opts: Omit<CreatePipelineOptions, 'backend'>): RenderPipeline {
  const slotId = opts.slotId;
  const assets = opts.assets ?? {};
  const audio = opts.audio ?? new AudioEngine();
  switch (backend) {
    case 'mse':
      return new MpegtsRendererPipeline({
        slotId,
        videoBuffer: opts.videoBuffer,
        isLive: opts.isLive,
        audio,
        assets,
      });
    case 'webrtc':
      return new WebRtcRendererPipeline({ slotId, audio, assets });
    case 'wasm-ffmpeg':
      return new WasmRendererPipeline(slotId, assets, audio);
    case 'webcodecs-hw':
    case 'webcodecs-sw':
      return new WebCodecsRendererPipeline({
        slotId,
        assets,
        decoderMode: opts.decoderMode ?? (backend === 'webcodecs-hw' ? 'hardware' : 'software'),
        useVideoRender: opts.useVideoRender ?? false,
        audio,
      });
    default: {
      const _exhaustive: never = backend;
      throw new Error(`Unknown render backend: ${String(_exhaustive)}`);
    }
  }
}

/**
 * 自动选择后端:仅依据当前环境,不需要 codec config(配置会在 feedVideoConfig 时到达)。
 */
export function autoChoose(opts: Omit<CreatePipelineOptions, 'backend'>): RenderPipeline {
  if (opts.source?.protocol === 'webrtc') {
    return new WebRtcRendererPipeline({
      slotId: opts.slotId,
      audio: opts.audio ?? new AudioEngine(),
      assets: opts.assets,
    });
  }
  // 1. MSE：仅在 target 是 video 且环境支持 MediaSource + mpegts.js 时选择
  if (opts.target.kind === 'video' && typeof MediaSource !== 'undefined') {
    if (canMpegtsRun()) {
      return new MpegtsRendererPipeline({
        slotId: opts.slotId,
        videoBuffer: opts.videoBuffer,
        isLive: opts.isLive,
        audio: opts.audio ?? new AudioEngine(),
        assets: opts.assets,
      });
    }
  }
  // 2. WebCodecs（默认 hardware，可由 decoderMode 控制）
  if (typeof VideoDecoder !== 'undefined') {
    const mode = opts.decoderMode ?? 'auto';
    if (mode === 'software') {
      return new WebCodecsRendererPipeline({ ...opts, decoderMode: 'software' });
    }
    return new WebCodecsRendererPipeline({ ...opts, decoderMode: 'hardware' });
  }
  // 3. WASM 兜底
  return new WasmRendererPipeline(opts.slotId, opts.assets ?? {}, opts.audio ?? new AudioEngine());
}

/**
 * mpegts.js 是否能在当前浏览器中运行？
 * - isSupported():基础检查(MediaSource + Web Worker + WebSocket)。
 */
function canMpegtsRun(): boolean {
  try {
    return mpegts.isSupported();
  } catch {
    return false;
  }
}

/**
 * 用于上层在拿到 VideoConfig 后做更精细的探测(可选):
 * MSE 是否能直接吃这个 codec?(走 mpegts.js 路径时由它自己判断)
 */
export function isCodecSupportedByMSE(config: VideoConfig): boolean {
  if (typeof MediaSource === 'undefined') return false;
  const codec = config.codec;
  if (!codec.startsWith('avc1') && !codec.startsWith('hvc1') && !codec.startsWith('hev1')) {
    return false;
  }
  return MediaSource.isTypeSupported(`video/mp4; codecs="${codec}"`);
}
