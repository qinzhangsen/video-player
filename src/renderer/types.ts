/**
 * 渲染管线统一抽象:把"解码 + 渲染"合并成一个对象,使三种后端(mse / wasm-ffmpeg / webcodecs-*)
 * 在 PlaybackEngine 层对外形态一致。
 *
 * 设计要点:
 * - RenderTarget 用 kind 区分 canvas 和 video 元素;具体管线自行决定是否支持某类 target。
 * - FLV 经 transport.worker 解复用后使用 feedVideoConfig/feedVideoPacket；
 * - 裸 Annex-B 使用 feedRawVideoData，由 JMuxer 完成解析和 fMP4 封装；
 * - wasm/webcodecs 管线把结构化媒体包转发到 DecoderWorker。
 * - 内部事件:'configured'(真实后端确认)、'frame'(只 wasm/webcodecs 触发,MSE 不直接产出 VideoFrame)、
 *   'buffering'(MSE 启动期)、'error'。
 */

import type { SourceOptions } from '../shared/protocol';
import type { VideoConfig, VideoPacket, AudioConfig, AudioPacket } from '../shared/media';
import type { ErrorCode, ErrorSeverity, PipelineError } from '../shared/error-code';
import type { StreamEndPayload } from '../shared/stream-end';
import type { MediaStats, PlayerStatus, WebRtcAudioStats } from '../shared/stats';
import type { WebRtcControl, WebRtcControlError } from './WebRtcControlChannel';
import { TypedEventEmitter } from '../shared/TypedEventEmitter';

export type RenderBackend =
  | 'mse'
  | 'webrtc'
  | 'wasm-ffmpeg'
  | 'webcodecs-hw'
  | 'webcodecs-sw'
  | 'native-mp4';

export type RenderTarget =
  | { kind: 'canvas'; canvas: HTMLCanvasElement }
  | { kind: 'video'; video: HTMLVideoElement };

/**
 * 重新导出标准生命周期类型，调用方无需仅为标注回调类型而导入 `shared/stats`。
 */
export type RenderStatus = PlayerStatus;

export interface RenderPipelineStats {
  media?: MediaStats;
  webRtcAudio?: WebRtcAudioStats;
  backend: RenderBackend;
  /** 解码后端专有 fps(wasm/webcodecs);MSE 通过 video.getVideoPlaybackQuality() 估算 */
  fps: number;
  /** 因背压/编码切换/丢帧累计 */
  dropped: number;
}

/**
 * 结构化管线错误。未提供 `severity` 时默认使用 `classifyError(code)` 推导。
 */
export interface PipelineErrorPayload {
  code: ErrorCode;
  severity?: ErrorSeverity;
  fatal: boolean;
  message: string;
  detail?: unknown;
}

export interface RenderPipelineEvents {
  /** 控制句柄随 PeerConnection 创建、销毁而改变；错误不等同于媒体播放失败。 */
  controlChange: { control: WebRtcControl | null; error?: WebRtcControlError };
  configured: { backend: RenderBackend };
  /** Latest FLV video packet PTS at demux time; not synchronized to the displayed frame. */
  rawFlvPts: number;
  /** 已呈现视频帧；pts/duration 统一使用毫秒。 */
  frame: { pts: number; duration: number };
  /**
   * 状态机的权威事件。监听方（UI、监控面板）应订阅此事件，
   * 不要从媒体元素事件推断状态转换。
   * 当转换由结构化错误触发时会设置 `error` 字段。
   */
  state: { status: RenderStatus; error?: PipelineError };
  /** 输入流已经结束或远端永久关闭。 */
  streamEnd: StreamEndPayload;
  error: PipelineErrorPayload;
}

type Listener<T> = (data: T) => void;

export interface RenderPipeline {
  readonly backend: RenderBackend;

  /**
   * 可选:如果 true,管线自己管理传输层(WebSocket 握手、字节接收、解复用、fMP4 mux
   * 全部内部完成,例如 FLV/MSE Player)。PlaybackEngine 会跳过 TransportWorkerClient 的创建,
   * 改为调用 `load(source)` 启动。
   */
  readonly ownsTransport?: boolean;

  /** 绑定到具体的 canvas / video 元素;同一管线只能 attach 一次 */
  attach(target: RenderTarget): Promise<void> | void;
  detach(): void;

  /**
   * 当 ownsTransport === true 时由 PlaybackEngine.start() 调用,代替 transport.start(source)。
   * 默认实现 no-op。
   */
  load?(source: SourceOptions): void;
  /** WebRTC 通用 DataChannel 控制句柄；其他管线返回 null 或不提供。 */
  getControl?(): WebRtcControl | null;
  /**
   * 软暂停（可选）。PlaybackEngine.pause() 优先调用此方法，避免销毁式 unload。
   * 同一管线后续可被 resume() 唤醒。
   */
  pause?(): void;
  /**
   * 软恢复（可选）。与 pause() 配对，PlaybackEngine.resume() 优先调用。
   */
  resume?(): Promise<void>;
  /** fatal 后原地重建内部媒体资源；不需要恢复的管线可以省略。 */
  recover?(): void;
  /**
   * 硬销毁（可选）。PlaybackEngine 仅在 destroy/dispose 时调用；pause 不会触发。
   */
  unload?(): void;

  feedVideoConfig(config: VideoConfig): void;
  feedVideoPacket(packet: VideoPacket): void;
  /** WebSocket 裸 H.264/H.265 Annex-B 字节；由支持裸流的管线直接消费。 */
  feedRawVideoData?(data: Uint8Array): void;
  /** 私有协议重连、暂停时清理独立的音频时钟和解码队列。 */
  resetRawAudio?(): void;
  feedAudioConfig(config: AudioConfig): void;
  feedAudioPacket(packet: AudioPacket): void;

  /** 设置画布大小(MSE 模式下仅影响 video 元素的 CSS 尺寸) */
  resize(size: { w: number; h: number }): void;
  setFitMode(mode: 'contain' | 'stretch'): void;
  /** 在不保留 WebGL 绘图缓冲的情况下，截图前用现有纹理重绘。 */
  redrawForCapture?(): void;

  /** 显示占位画面（idle / paused / error / no-signal / reconnecting / frozen / buffering）。 */
  renderPlaceholder(status: RenderStatus): void;

  getStats(): RenderPipelineStats;

  /** 取消订阅 */
  on<E extends keyof RenderPipelineEvents>(event: E, listener: Listener<RenderPipelineEvents[E]>): () => void;
  dispose(): void;
}

export class RenderPipelineEmitter extends TypedEventEmitter<RenderPipelineEvents> {
  constructor() {
    super('renderer');
  }
}
