/**
 * Stats / telemetry types.
 */
// 统计对象只描述运行状态，不参与播放控制，便于 UI 和监控系统独立消费。

import type { PipelineError } from './error-code';

export type DecoderBackendTag =
  | 'mse'
  | 'webrtc'
  | 'wasm-ffmpeg'
  | 'webcodecs-hw'
  | 'webcodecs-sw';

/**
 * Canonical slot lifecycle states.
 *
 * Authoritative transitions are emitted by render pipelines as the `state` event;
 * {@link SlotStats.status} mirrors the latest emission so dashboards can poll.
 */
export type SlotStatus =
  | 'idle'
  | 'connecting'
  | 'buffering'
  | 'playing'
  | 'reconnecting'
  | 'paused'
  | 'frozen'
  | 'error'
  | 'no-signal';

export interface TransportStats {
  bytesReceived: number;
  packetsReceived: number;
  reconnectCount: number;
  currentRttMs: number;
  /** Effective transport-level bitrate (bps, exponentially smoothed) */
  bitrateBps: number;
}

export interface DecoderStats {
  /** MSE 模式下解码由浏览器完成,仍使用 'mse' 标识;WebCodecs/WASM 走原三种标识 */
  backend: DecoderBackendTag;
  hwAccelerated: boolean;
  fps: number;
  dropped: number;
  decodeLatencyMs: number;
  queueDepth: number;
}

export interface SlotStats {
  slotId: string;
  transport?: TransportStats;
  decoder?: DecoderStats;
  lastFramePts: number;
  lastFrameAt: number;
  status: SlotStatus;
  health: 'healthy' | 'warning' | 'critical';
  /**
   * Last structured error emitted by the slot. Cleared on a successful
   * (re)connection so dashboards can distinguish historical errors.
   */
  lastError?: PipelineError;
}
