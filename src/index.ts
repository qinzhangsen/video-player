/**
 * hq-video-player 公共 API。
 *
 * 主入口:Player(jessibuca 风格的实例化单路播放器)。
 * - `new Player({ container })` + `player.play(url)` 是 0.3.0 之后的主路径。
 * - 旧 `hqVideoPlayer` 静态类保留为向后兼容 shim：
 *   - `hqVideoPlayer.create(opts)` → 等价于 `new Player(opts)`,推荐使用;
 *   - `hqVideoPlayer.bindVideoChannel / bindCanvasChannel / connect / pause / clear`
 *     仍然可用,但内部为每个绑定创建一个独立的 Player 实例并保留注册表,
 *     输出已被标记为 `@deprecated`。
 * - `MonitorSlot` / 5 种后端 / ErrorCode / TransportWorkerHub 内部基础设施无改动。
 *
 * 子模块路径：
 *   - src/core        :Player / PlayerOptions / PlayerEvents / PlayerInternals / MonitorSlot / hqVideoPlayer
 *   - src/renderer    :RenderPipeline 工厂 + 5 种后端
 *   - src/decoder     :DecoderProbe / IDecoder / WasmDecoder / WebCodecsDecoder
 *   - src/shared      :protocol / media / stats / error-code / jitter / messages
 *   - src/transport   :ITransport
 *   - src/ui          :PlayerContainer / PlayerControlBar / PlayerOverlays /
 *                     PlayerScreenshot / PlayerRecorder / PlayerWatermark / icons / i18n
 */

// ---------- 主入口 ----------
export { Player } from './core/Player';
export type {
  PlayerOptions,
  PlayerContainer,
  PlayerWatermarkOptions,
} from './core/PlayerOptions';
export type {
  PlayerEventsMap,
  PlayerEventName,
  PlayerEventListener,
  PlayerErrorPayload,
  PlayerScreenshotResult,
  PlayerRecordHandle,
  PlayerRecordResult,
  PlayerVolumePayload,
  PlayerFullscreenPayload,
  PlayerRotatePayload,
  PlayerScalePayload,
  PlayerWatermarkPayload,
  PlayerStatsPayload,
} from './core/PlayerEvents';

// ---------- 兼容 shim ----------
export { hqVideoPlayer } from './core/hqVideoPlayer';
export type { hqVideoPlayerOptions } from './core/hqVideoPlayer';
export { MonitorSlot } from './core/MonitorSlot';
export type { SlotOptions, SlotStatus } from './core/MonitorSlot';
export type { SlotRect, VideoFitMode } from './core/wall-types';

// ---------- 渲染管线 ----------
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

// ---------- 解码后端 ----------
export type {
  DecoderBackend,
  DecoderMode,
  IDecoder,
  DecoderEvents,
} from './decoder/IDecoder';

export { chooseBackend, probeConfigSupport } from './decoder/DecoderProbe';

// ---------- 传输 / 数据源 ----------
export type { SourceOptions, DecoderAssetOptions, SourceProtocol } from './shared/protocol';
export type { ITransport, ITransportEvents, TransportErrorPayload } from './transport/ITransport';

// ---------- 媒体 ----------
export type {
  VideoConfig,
  VideoPacket,
  AudioConfig,
  AudioPacket,
  VideoCodecString,
} from './shared/media';
export { AudioEngine } from './audio/AudioEngine';
export type { AudioMode, AudioPath, PcmAudioFrame } from './audio/types';

// ---------- 统计信息 ----------
export type {
  SlotStats,
  DecoderStats,
  TransportStats,
} from './shared/stats';

// ---------- 错误码和抖动 ----------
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

// 当打包器不会处理 JavaScript 入口的 CSS 副作用时，调用方可以显式导入样式表。
import './ui/styles/wall.css';
import './ui/styles/player.css';
