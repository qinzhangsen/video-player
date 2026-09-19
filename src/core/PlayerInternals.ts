/**
 * PlayerInternals:每个 Player 实例独立维护的"逻辑"状态。
 *
 * 它独立于 MonitorSlot 的 stats 对象,集中处理:
 * - source 缓存:每次 play() 都更新 currentSource / currentUrl;
 * - volume / muted:Player 自身的音量控制器,与浏览器 video.muted 同步;
 * - 录像缓冲:MediaRecorder chunks;
 * - 截图解析:PlayerScreenshot 转 Blob 时的 pending state;
 * - 旋转 / 缩放:渲染层 transform 的复用;
 * - 心跳:lastFrameAt 长时间不更新 → emit('timeout');
 * - watermark 状态:反映给 UI 层维护 visibility。
 *
 * 注:这个文件故意保持"无 DOM 依赖",只做状态聚合;真正操作 DOM 的活交给 ui/* 子模块。
 */

import type { SourceOptions } from '../shared/protocol';
import type { SlotStats } from '../shared/stats';
import type { ErrorCode } from '../shared/error-code';
import { ErrorCode as ErrorCodes } from '../shared/error-code';
import type { PlayerWatermarkOptions } from './PlayerOptions';

export interface RecordInternalState {
  active: boolean;
  chunks: Blob[];
  bytesRecorded: number;
  startedAt: number;
  suggestedFilename: string;
  recorder: MediaRecorder | null;
  mimeType: string;
}

export interface WatermarkInternalState {
  options: PlayerWatermarkOptions | null;
  timer: number | null;
}

export interface HeartbeatState {
  enabled: boolean;
  intervalMs: number;
  timeoutMs: number;
  /** 上次 stats 心跳 */
  lastTickAt: number;
  /** 上次检测到已渲染帧的时间（performance.now()）。 */
  lastFrameAt: number;
  /** 超时定时器 */
  timer: number | null;
  /** 当前已处于 timeout 状态?避免重复 emit */
  inTimeout: boolean;
}

export interface PlayerInternalsState {
  slotId: string;
  source: SourceOptions | null;
  volume: number;
  muted: boolean;
  rotate: number;
  scale: number;
  fullscreen: boolean;
  lastStats: SlotStats;
  record: RecordInternalState;
  watermark: WatermarkInternalState;
  heartbeat: HeartbeatState;
  destroyed: boolean;
  /** 最近的错误 code(payload)。 */
  lastError: { code: ErrorCode; message: string } | null;
}

export function createPlayerInternals(
  slotId: string,
  opts: { heartbeat: number; timeout: number; muted: boolean; volume: number; rotate: number; scale: number },
): PlayerInternalsState {
  return {
    slotId,
    source: null,
    volume: Math.max(0, Math.min(1, opts.volume)),
    muted: opts.muted,
    rotate: opts.rotate % 360,
    scale: opts.scale,
    fullscreen: false,
    lastStats: {
      slotId,
      lastFramePts: 0,
      lastFrameAt: 0,
      status: 'idle',
      health: 'healthy',
    },
    record: {
      active: false,
      chunks: [],
      bytesRecorded: 0,
      startedAt: 0,
      suggestedFilename: '',
      recorder: null,
      mimeType: 'video/webm',
    },
    watermark: {
      options: null,
      timer: null,
    },
    heartbeat: {
      enabled: opts.heartbeat > 0,
      intervalMs: Math.max(500, opts.heartbeat),
      timeoutMs: Math.max(opts.timeout, 1000),
      lastTickAt: performance.now(),
      lastFrameAt: performance.now(),
      timer: null,
      inTimeout: false,
    },
    destroyed: false,
    lastError: null,
  };
}

/**
 * 启动心跳定时器:
 * - 每 intervalMs 检查 lastFrameAt 是否过期 > timeoutMs;
 * - 过期且处于 'playing' / 'buffering',则 emit('timeout')。
 *
 * 返回 stop 函数;由调用方控制生命周期。
 */
export function startHeartbeat(
  state: PlayerInternalsState,
  callbacks: { onTick: (stats: SlotStats) => void; onTimeout: (code: ErrorCode, message: string) => void; onStatsChange: (status: string) => void },
): () => void {
  const hb = state.heartbeat;
  if (!hb.enabled) return () => undefined;
  hb.timer = window.setInterval(() => {
    if (state.destroyed) return;
    const now = performance.now();
    hb.lastTickAt = now;
    const status = state.lastStats.status;
    const sinceFrame = now - hb.lastFrameAt;
    if ((status === 'playing' || status === 'buffering') && sinceFrame > hb.timeoutMs) {
      if (!hb.inTimeout) {
        hb.inTimeout = true;
        // 标记 stats.status 为 no-signal;但不直接修改 lastStats 以保留事件流,
        // 只在 lastError 上记录。
        state.lastError = { code: ErrorCodes.WEBRTC_TRACK_TIMEOUT, message: 'heartbeat timeout' };
        callbacks.onTimeout(ErrorCodes.WEBRTC_TRACK_TIMEOUT, `no frame for >${hb.timeoutMs}ms`);
        callbacks.onStatsChange('no-signal');
      }
    } else if (hb.inTimeout && status === 'playing') {
      hb.inTimeout = false;
    }
    callbacks.onTick(state.lastStats);
  }, hb.intervalMs);
  return () => {
    if (hb.timer != null) {
      window.clearInterval(hb.timer);
      hb.timer = null;
    }
  };
}

/** 在每帧渲染成功后刷新心跳，并返回本帧是否结束了超时状态。 */
export function markFrame(state: PlayerInternalsState): boolean {
  const recoveredFromTimeout = state.heartbeat.inTimeout;
  state.heartbeat.lastFrameAt = performance.now();
  state.heartbeat.inTimeout = false;
  return recoveredFromTimeout;
}

/** 录像 chunks 追加;返回累计字节数。 */
export function recordAppend(state: PlayerInternalsState, chunk: Blob): number {
  state.record.bytesRecorded += chunk.size;
  state.record.chunks.push(chunk);
  return state.record.bytesRecorded;
}

/** 录像停止后打包 Blob;返回 blob/url/durationMs。 */
export function recordFinalize(
  state: PlayerInternalsState,
): { blob: Blob; url: string; durationMs: number } | null {
  if (!state.record.active) return null;
  const blob = new Blob(state.record.chunks, { type: state.record.mimeType });
  const url = URL.createObjectURL(blob);
  const durationMs = performance.now() - state.record.startedAt;
  return { blob, url, durationMs };
}

export function recordReset(state: PlayerInternalsState): void {
  state.record = {
    active: false,
    chunks: [],
    bytesRecorded: 0,
    startedAt: 0,
    suggestedFilename: '',
    recorder: null,
    mimeType: 'video/webm',
  };
}
