/**
 * 统计信息和遥测类型。
 */
// 统计对象只描述运行状态，不参与播放控制，便于 UI 和监控系统独立消费。

import type { PipelineError } from './error-code';

export type DecoderBackendTag =
  | 'mse'
  | 'webrtc'
  | 'wasm-ffmpeg'
  | 'webcodecs-hw'
  | 'webcodecs-sw'
  | 'native-mp4';

/**
 * 标准的播放实例生命周期状态。
 *
 * 渲染管线通过 `state` 事件发出权威状态转换；
 * {@link PlayerStats.status} 镜像最新状态，供监控面板轮询。
 */
export type PlayerStatus =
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
  /** MEDIA_FRAME_S 按帧头计数，包含解码前被过滤或解析失败的包，重连后清零。 */
  rawVideoPackets?: number;
  rawAudioPackets?: number;
  /** 最近一次收到的音频 byEncodeType，保留设备原始编号。 */
  rawAudioEncodeType?: number;
  /** 实际传输层比特率（bps，经过指数平滑）。 */
  bitrateBps: number;
}

export interface DecoderStats {
  /** MSE 模式下解码由浏览器完成,仍使用 'mse' 标识;WebCodecs/WASM 走原三种标识 */
  backend: DecoderBackendTag;
  hwAccelerated: boolean;
  fps: number;
  dropped: number;
}

/** 协商结果与当前接收的 RTP 音频编码分别报告。 */
export interface WebRtcAudioStats {
  negotiatedCodecs?: readonly string[];
  codec?: string;
  clockRate?: number;
  channels?: number;
  payloadType?: number;
}

/** 只报告媒体源或接收端能够提供的字段。 */
export interface MediaStats {
  videoCodec?: string;
  width?: number;
  height?: number;
  videoDecoder?: string;
  framesDecoded?: number;
  /** Canvas 完成绘制的帧数，不包含等待渲染时被替换的帧。 */
  framesRendered?: number;
  videoPacketsLost?: number;
  videoJitterMs?: number;
  audioCodec?: string;
  hasAudio?: boolean;
  audioSampleRate?: number;
  audioChannels?: number;
  audioPath?: 'native' | 'wasm' | 'disabled';
}

export interface PlayerStats {
  media?: MediaStats;
  webRtcAudio?: WebRtcAudioStats;
  playerId: string;
  transport?: TransportStats;
  decoder?: DecoderStats;
  /** 最近已呈现视频帧的 PTS，单位为毫秒。 */
  lastFramePts: number;
  lastFrameAt: number;
  status: PlayerStatus;
  health: 'healthy' | 'warning' | 'critical';
  /**
   * 播放实例最近发出的结构化错误。连接成功（或重连成功）后清除，
   * 便于监控面板区分历史错误。
   */
  lastError?: PipelineError;
}

/** 对外返回不可反向修改内部状态的统计快照。 */
export function snapshotPlayerStats(stats: PlayerStats): PlayerStats {
  return {
    ...stats,
    media: stats.media ? { ...stats.media } : undefined,
    webRtcAudio: stats.webRtcAudio ? { ...stats.webRtcAudio } : undefined,
    transport: stats.transport ? { ...stats.transport } : undefined,
    decoder: stats.decoder ? { ...stats.decoder } : undefined,
    lastError: stats.lastError
      ? { ...stats.lastError, detail: cloneDetail(stats.lastError.detail) }
      : undefined,
  };
}

function cloneDetail(detail: unknown): unknown {
  if (detail === undefined || detail === null || typeof detail !== 'object') return detail;
  const structuredCloneFn = (globalThis as typeof globalThis & {
    structuredClone?: (value: unknown) => unknown;
  }).structuredClone;
  if (structuredCloneFn) {
    try {
      return structuredCloneFn(detail);
    } catch {
      // Fall through to the JSON-compatible fallback for diagnostic values.
    }
  }
  try {
    // Chrome 86 does not expose structuredClone; diagnostics are JSON-shaped.
    return JSON.parse(JSON.stringify(detail)) as unknown;
  } catch {
    // Error、DOM 对象和循环引用只用于诊断，不允许其破坏 stats 获取。
    return String(detail);
  }
}
