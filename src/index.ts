/**
 * hq-video-player 公共 API。
 *
 * 用户只需要从这里 import;内部实现位于 src/* 各子目录,本文件按命名空间重新导出。
 *
 * 高层 API:
 *   - hqVideoPlayer.configure(opts)
 *   - hqVideoPlayer.bindVideoChannel(video, source, opts)
 *   - hqVideoPlayer.connect() / clear()
 *
 * 渲染管线:
 *   - createRenderPipeline({backend, target, slotId})
 *   - 自动选择:autoChoose({...})
 *   - 后端类型:RenderBackend = 'mse' | 'webrtc' | 'wasm-ffmpeg' | 'webcodecs-hw' | 'webcodecs-sw'
 */

export { hqVideoPlayer } from './core/hqVideoPlayer';
export { MonitorSlot } from './core/MonitorSlot';
export type { hqVideoPlayerOptions } from './core/hqVideoPlayer';
export type { SlotOptions, SlotStatus } from './core/MonitorSlot';
export type { SlotRect, VideoFitMode } from './core/wall-types';

// ---------- Render pipeline ----------
export type {
  RenderBackend,
  RenderStatus,
  RenderTarget,
  RenderPipeline,
  RenderPipelineEvents,
  RenderPipelineStats,
  PipelineErrorPayload,
} from './renderer/types';

export {
  createRenderPipeline,
  createByBackend,
  autoChoose,
  isCodecSupportedByMSE,
} from './renderer/RendererPipelineFactory';
export { supportsWebRtcHevc } from './renderer/WebRtcRendererPipeline';

// ---------- Decoder backend ----------
export type {
  DecoderBackend,
  DecoderMode,
  IDecoder,
  DecoderEvents,
} from './decoder/IDecoder';

export { chooseBackend, probeConfigSupport } from './decoder/DecoderProbe';

// ---------- Transport / Source ----------
export type { SourceOptions, DecoderAssetOptions, SourceProtocol } from './shared/protocol';
export type { ITransport, ITransportEvents, TransportErrorPayload } from './transport/ITransport';

// ---------- Media ----------
export type {
  VideoConfig,
  VideoPacket,
  AudioConfig,
  AudioPacket,
  VideoCodecString,
} from './shared/media';

// ---------- Stats ----------
export type {
  SlotStats,
  DecoderStats,
  TransportStats,
} from './shared/stats';

// ---------- Error codes & jitter ----------
export {
  ErrorCode,
  classifyError,
} from './shared/error-code';
export type {
  ErrorCode as ErrorCodeType,
  ErrorSeverity,
  PipelineError,
} from './shared/error-code';
export { slotIdJitterMs } from './shared/jitter';

// Consumers may import the stylesheet explicitly when their bundler does not
// process CSS side effects from the JavaScript entry.
import './ui/styles/wall.css';
