/**
 * 渲染管线工厂。
 *
 * 职责:
 * - 把 `decoderBackend` 字符串映射到对应的 RenderPipeline 实现。
 * - 通过 PlaybackPlan 统一解析自动选择与显式后端；此处只负责实例化具体管线。
 *
 * 当前实现:
 * - FLV + MSE → MseRendererPipeline（@hq-video/mse-player）；
 * - 裸 H.264/H.265 + MSE → JMuxerRawMseRendererPipeline（JMuxer）；
 * - wasm-ffmpeg → WasmRendererPipeline(canvas + WASM 解码 + WebGL 渲染)
 * - webcodecs-hw/sw → WebCodecsRendererPipeline(canvas + WebCodecs + WebGL 渲染)
 */

import {
  isRawAnnexBProtocol,
  type DecoderAssetOptions,
} from '../shared/protocol';
import type { DecoderMode } from '../decoder/IDecoder';
import { supportsWebCodecs } from '../decoder/DecoderProbe';
import { MseRendererPipeline } from './MseRendererPipeline';
import { WasmRendererPipeline } from './WasmRendererPipeline';
import { WebCodecsRendererPipeline } from './WebCodecsRendererPipeline';
import { WebRtcRendererPipeline } from './WebRtcRendererPipeline';
import { JMuxerRawMseRendererPipeline } from './JMuxerRawMseRendererPipeline';
import { NativeMp4RendererPipeline } from './NativeMp4RendererPipeline';
import { AudioEngine } from '../audio/AudioEngine';
import type { MsePlaybackOptions } from '../core/PlayerOptions';
import type { SourceOptions } from '../shared/protocol';
import { type RenderBackend, type RenderPipeline, type RenderTarget } from './types';
import { resolvePlaybackPlan, supportsMsePlayback } from '../core/PlaybackPlan';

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
  /** 是否主动追赶 MSE 直播延迟。 */
  liveBufferLatencyChasing?: boolean;
  /** MSE 后端的直播缓冲/低延迟策略。 */
  mse?: MsePlaybackOptions;
  source?: SourceOptions;
  /** 所有后端共用的音频输出与控制层。 */
  audio?: AudioEngine;
}
export function createRenderPipeline(opts: CreatePipelineOptions): RenderPipeline {
  const plan = resolvePlaybackPlan({
    source: opts.source,
    backend: opts.backend,
    decoderMode: opts.decoderMode,
    useVideoRender: opts.useVideoRender,
    supportsMse: supportsMsePlayback(),
    supportsWebCodecs: supportsWebCodecs(),
  });
  if (opts.target.kind !== plan.targetKind) {
    throw new Error(`Playback plan requires a ${plan.targetKind} target, got ${opts.target.kind}`);
  }
  return createByBackend(plan.backend, opts);
}

function createByBackend(backend: RenderBackend, opts: Omit<CreatePipelineOptions, 'backend'>): RenderPipeline {
  const playerId = opts.playerId;
  const assets = opts.assets ?? {};
  const audio = opts.audio ?? new AudioEngine();
  switch (backend) {
    case 'native-mp4':
      return new NativeMp4RendererPipeline();
    case 'mse':
      if (opts.source && isRawAnnexBProtocol(opts.source.protocol)) {
        return new JMuxerRawMseRendererPipeline(opts.source);
      }
      return new MseRendererPipeline({
        playerId,
        videoBuffer: opts.videoBuffer,
        isLive: opts.isLive,
        liveBufferLatencyChasing: opts.liveBufferLatencyChasing,
        mse: opts.mse,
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
