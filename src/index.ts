/**
 * hq-video-player 公共 API。
 *
 * 用户只需要从这里 import;内部实现位于 src/* 各子目录,本文件按命名空间重新导出。
 *
 * 高层 API:
 *   - MonitorWall.configure(opts)
 *   - MonitorWall.bindVideoChannel(video, source, opts)
 *   - MonitorWall.connect() / clear()
 *
 * 渲染管线:
 *   - createRenderPipeline({backend, target, slotId})
 *   - 自动选择:autoChoose({...})
 *   - 后端类型:RenderBackend = 'mse' | 'webrtc' | 'wasm-ffmpeg' | 'webcodecs-hw' | 'webcodecs-sw'
 */

export { MonitorWall } from './core/MonitorWall';
export { MonitorSlot } from './core/MonitorSlot';
export type { MonitorWallOptions } from './core/MonitorWall';
export type { SlotOptions, SlotStatus } from './core/MonitorSlot';
export type { SlotRect, VideoFitMode } from './core/wall-types';

// ---------- Render pipeline ----------
export type {
  RenderBackend,
  RenderTarget,
  RenderPipeline,
  RenderPipelineEvents,
  RenderPipelineStats,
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
export type { ITransport, ITransportEvents } from './transport/ITransport';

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

// Consumers may import the stylesheet explicitly when their bundler does not
// process CSS side effects from the JavaScript entry.
import './ui/styles/wall.css';
