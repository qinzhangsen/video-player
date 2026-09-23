/**
 * hq-video-player 公共 API。
 *
 * 主入口:Player(jessibuca 风格的实例化单路播放器)。
 * - `new Player({ container })` + `player.play(url)` 是 0.3.0 之后的主路径。
 * - 渲染管线、MonitorSlot 与 Worker Hub 均为 Player 的内部基础设施。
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
  PlayerStatsPayload,
  PlayerTimeUpdatePayload,
} from './core/PlayerEvents';

export type { VideoFitMode } from './core/wall-types';

export type { DecoderMode } from './decoder/IDecoder';

// ---------- 传输 / 数据源 ----------
export type { SourceOptions, DecoderAssetOptions, SourceProtocol } from './shared/protocol';
export type { PlaybackTimeInput, PlaybackTimeSnapshot, PlaybackClockOptions } from './shared/playback-time';
export type { AudioMode, AudioPath } from './audio/types';

// ---------- 统计信息 ----------
export type {
  SlotStatus,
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
