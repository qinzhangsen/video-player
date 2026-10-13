/**
 * 渲染管线工厂。
 *
 * 职责:
 * - 把 `decoderBackend` 字符串映射到对应的 RenderPipeline 实现。
 * - 提供 autoChoose:按 MSE → WebCodecs HW → WebCodecs SW → WASM 顺序自动选择,
 *   上层可以用 decoderBackend 显式覆盖。
 *
 * 当前实现:
 * - FLV + MSE → MseRendererPipeline（@hq-video/mse-player）；
 * - 裸 H.264/H.265 + MSE → JMuxerRawMseRendererPipeline（JMuxer）；
 * - wasm-ffmpeg → WasmRendererPipeline(canvas + WASM 解码 + WebGL 渲染)
 * - webcodecs-hw/sw → WebCodecsRendererPipeline(canvas + WebCodecs + WebGL 渲染)
 */

import {
  isMseFlvProtocol,
  isRawAnnexBProtocol,
  type DecoderAssetOptions,
} from '../shared/protocol';
import type { DecoderMode } from '../decoder/IDecoder';
import msePlayer from '@hq-video/mse-player';
import { MseRendererPipeline } from './MseRendererPipeline';
import { WasmRendererPipeline } from './WasmRendererPipeline';
import { WebCodecsRendererPipeline } from './WebCodecsRendererPipeline';
import { WebRtcRendererPipeline } from './WebRtcRendererPipeline';
import { JMuxerRawMseRendererPipeline } from './JMuxerRawMseRendererPipeline';
import { AudioEngine } from '../audio/AudioEngine';
import type { SourceOptions } from '../shared/protocol';
import { type RenderBackend, type RenderPipeline, type RenderTarget } from './types';

export interface CreatePipelineOptions {
  playerId: string;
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
      playerId: opts.playerId,
      audio: opts.audio ?? new AudioEngine(),
      assets: opts.assets,
      videoBuffer: opts.videoBuffer,
      isLive: opts.isLive,
    });
  }
  if (opts.backend === 'auto') {
    return autoChoose(opts);
  }
  return createByBackend(opts.backend, opts);
}

function createByBackend(backend: RenderBackend, opts: Omit<CreatePipelineOptions, 'backend'>): RenderPipeline {
  const playerId = opts.playerId;
  const assets = opts.assets ?? {};
  const audio = opts.audio ?? new AudioEngine();
  switch (backend) {
    case 'mse':
      if (opts.source && isRawAnnexBProtocol(opts.source.protocol)) {
        return new JMuxerRawMseRendererPipeline(opts.source);
      }
      return new MseRendererPipeline({
        playerId,
        videoBuffer: opts.videoBuffer,
        isLive: opts.isLive,
        audio,
        assets,
      });
    case 'webrtc':
      return new WebRtcRendererPipeline({
        playerId,
        audio,
        assets,
        videoBuffer: opts.videoBuffer,
        isLive: opts.isLive,
      });
    case 'wasm-ffmpeg':
      return new WasmRendererPipeline(playerId, assets, audio);
    case 'webcodecs-hw':
    case 'webcodecs-sw':
      return new WebCodecsRendererPipeline({
        playerId,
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
function autoChoose(opts: Omit<CreatePipelineOptions, 'backend'>): RenderPipeline {
  if (opts.source?.protocol === 'webrtc') {
    return new WebRtcRendererPipeline({
      playerId: opts.playerId,
      audio: opts.audio ?? new AudioEngine(),
      assets: opts.assets,
      videoBuffer: opts.videoBuffer,
      isLive: opts.isLive,
    });
  }
  // 1. MSE：裸流交给 JMuxer，FLV 交给 MSE Player。
  if (opts.target.kind === 'video' && opts.source && typeof MediaSource !== 'undefined') {
    if (isRawAnnexBProtocol(opts.source.protocol)) {
      return new JMuxerRawMseRendererPipeline(opts.source);
    }
    if (isMseFlvProtocol(opts.source.protocol) && canMsePlayerRun()) {
      return new MseRendererPipeline({
        playerId: opts.playerId,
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
  return new WasmRendererPipeline(opts.playerId, opts.assets ?? {}, opts.audio ?? new AudioEngine());
}

/**
 * MSE Player 是否能在当前浏览器中运行？
 * - isSupported():基础检查(MediaSource + Web Worker + WebSocket)。
 */
function canMsePlayerRun(): boolean {
  try {
    return msePlayer.isSupported();
  } catch {
    return false;
  }
}
