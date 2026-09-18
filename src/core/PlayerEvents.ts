/**
 * PlayerEvents:Player 对外暴露的事件集合。
 *
 * - 事件名沿用 jessibuca 的 camelCase 风格(play / pause / fullscreen / volume / stats 等),
 *   与现有 MonitorSlot 的 camelCase 小写事件(`status` / `stats` / `error`)一起对外分发。
 * - player.on('error', cb) 回调签名是 `(err: PlayerErrorPayload, code: ErrorCode) => void`,
 *   第二个参数保持向后兼容并允许基于 ErrorCode 分支。
 */

import type { ErrorCode, PipelineError } from '../shared/error-code';
import type { SlotStats } from '../shared/stats';
import type { SourceOptions } from '../shared/protocol';
import type { PlaybackTimeSnapshot } from '../shared/playback-time';

/** 规范化、对外可读的 Player 错误负载;带结构化 code。 */
export interface PlayerErrorPayload {
  code: ErrorCode;
  message: string;
  detail?: unknown;
  /** 兼容:来自管线 / slot 的最原始对象 */
  cause?: PipelineError | Error;
}

/** 截图成功后的返回结构。 */
export interface PlayerScreenshotResult {
  blob: Blob;
  /** 临时 URL(revoke 后会失效),由调用方决定何时调 URL.revokeObjectURL。 */
  url: string;
  /** 截图时的实际像素尺寸。 */
  width: number;
  height: number;
  /** 截图时间戳 ms。 */
  capturedAt: number;
}

/** 录像状态。 */
export interface PlayerRecordHandle {
  /** 本次录像产物的下载文件名(建议)。 */
  suggestedFilename: string;
  /** 录像进行中 true / 已停止 false。 */
  active: boolean;
  /** 已录制字节数。 */
  bytesRecorded: number;
}

/** 录像 stop 的返回结构。 */
export interface PlayerRecordResult extends PlayerRecordHandle {
  blob: Blob;
  url: string;
  durationMs: number;
}

/** 音量变化 payload。 */
export interface PlayerVolumePayload {
  /** 取值范围为 0..1。 */
  volume: number;
  muted: boolean;
}

/** 全屏切换 payload。 */
export interface PlayerFullscreenPayload {
  /** true 表示已进入全屏,false 表示已退出。 */
  fullscreen: boolean;
}

/** rotation 切换 payload。 */
export interface PlayerRotatePayload { rotate: number; }

/** scale 切换 payload。 */
export interface PlayerScalePayload { scale: number; }

/** watermark 操作 payload。 */
export interface PlayerWatermarkPayload {
  /** 当前生效的水印配置(clear 时为 null)。 */
  watermark: import('./PlayerOptions').PlayerWatermarkOptions | null;
}

/** stats 事件:除了继承 SlotStats,加一个 Player 级别的 currentSource。 */
export interface PlayerStatsPayload extends SlotStats {
  currentSource: SourceOptions | null;
}

export type PlayerTimeUpdatePayload = PlaybackTimeSnapshot;

export interface PlayerEventsMap {
  /** 生命周期:已绑定、开始播放 */
  play: void;
  /** 生命周期:调用 pause 或传输关闭 */
  pause: void;
  /** 一帧被成功绘制(后端 fps 基础上叠加一次;高频事件,默认不监听) */
  frame: { pts: number };
  /** 当前已呈现视频帧的 PTS 和相对/绝对回放时间。 */
  timeUpdate: PlayerTimeUpdatePayload;
  /** 错误:错误码 + 结构化负载 */
  error: PlayerErrorPayload;
  /** Stats 变更(1~2 Hz) */
  stats: PlayerStatsPayload;
  /** 全屏切换 */
  fullscreen: PlayerFullscreenPayload;
  /** 音量/静音切换 */
  volume: PlayerVolumePayload;
  /** 录像开始 */
  recordStart: PlayerRecordHandle;
  /** 录像中段进度(可选) */
  recordProgress: PlayerRecordHandle;
  /** 录像停止并产出 Blob */
  recordStop: PlayerRecordResult;
  /** 截图完成 */
  screenshot: PlayerScreenshotResult;
  /** watermark 被设置或清除 */
  watermark: PlayerWatermarkPayload;
  /** 旋转角度变更 */
  rotate: PlayerRotatePayload;
  /** 缩放变更 */
  scale: PlayerScalePayload;
  /** 状态字符串切换(对齐 MonitorSlot 的 status 事件;字段名沿用 jessibuca 的 'state')*/
  state: import('../shared/stats').SlotStatus;
  /** 与 state 类似,但 payload 与 MonitorSlot.stats 镜像一致,便于老用户用 on('stats') */
  status: import('../shared/stats').SlotStatus;
  /** 心跳超时:屏幕冻结或无信号 */
  timeout: { code: ErrorCode; message: string };
  /** 销毁(不可恢复) */
  destroy: void;
}

export type PlayerEventName = keyof PlayerEventsMap;
export type PlayerEventListener<E extends PlayerEventName> = (payload: PlayerEventsMap[E]) => void;
