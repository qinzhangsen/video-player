/**
 * hq-video-player 公共 API。
 *
 * 主入口:Player
 * - `new Player({ container })` + `player.play(url)` 是 0.3.0 之后的主路径。
 * - 渲染管线、PlaybackEngine 与 Worker Hub 均为 Player 的内部基础设施。
 */

// ---------- 主入口 ----------
export { Player } from './core/Player';
export type {
  PlayerOptions,
  PlayerContainer,
  MsePlaybackOptions,
} from './core/PlayerOptions';
export type { PlayerCandidateOptions, PlayerCandidateCommitOptions } from './core/PlayerCandidate';
export type { BackendChangeEvent, BackendChangeReason } from './core/BackendTracker';
export type { WebRtcReleaseReason, WebRtcSignalingAdapter, WebRtcSignalingOption, WebRtcSignalingResult } from './renderer/WebRtcSignalingAdapter';
export {
  WebRtcControlChannel,
  WEBRTC_CONTROL_LABEL,
  WEBRTC_CONTROL_PROTOCOL,
  WebRtcControlError,
} from './renderer/WebRtcControlChannel';
export type {
  WebRtcControl,
  WebRtcControlRequest,
  WebRtcControlResponse,
  WebRtcControlState,
  WebRtcControlEvent,
  WebRtcControlResult,
  WebRtcControlStatus,
  WebRtcDataChannelControlOptions,
} from './renderer/WebRtcControlChannel';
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

export type { VideoFitMode } from './core/PlayerOptions';

export type { DecoderMode } from './decoder/IDecoder';

// ---------- 传输 / 数据源 ----------
export type { SourceOptions, DecoderAssetOptions, SourceProtocol, WebRtcAudioCodec } from './shared/protocol';
export type { RawPacketParser, RawFrame, MediaFrameOptions, RawAudioCodec } from './demuxer/RawPacketDemuxer';
export type { StreamEndPayload, StreamEndReason } from './shared/stream-end';
export type { PlaybackTimeInput, PlaybackTimeSnapshot, PlaybackClockOptions } from './shared/playback-time';
export type { AudioMode, AudioPath } from './audio/types';

// ---------- 浏览器资源和播放准入 ----------
export { ResourceGovernor, getResourceGovernor } from './resource/ResourceGovernor';
export { BrowserResourceMonitor } from './resource/BrowserResourceMonitor';
export type {
  BrowserResourceSnapshot,
  PlayerResourceSnapshot,
  ResourceStateSnapshot,
  ResourceLevel,
  StreamVariant,
  ResourceAdmissionRequest,
  ResourceAdmissionDecision,
  ResourceGovernorEvents,
  ResourceGovernorOptions,
  ResourcePlayerRegistration,
} from './resource/resource-types';

// ---------- 统计信息 ----------
export type {
  PlayerStatus,
  PlayerStats,
  MediaStats,
  WebRtcAudioStats,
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
export { jitterMs } from './shared/jitter';
