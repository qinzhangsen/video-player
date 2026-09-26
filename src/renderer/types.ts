/**
 * 渲染管线统一抽象:把"解码 + 渲染"合并成一个对象,使三种后端(mse / wasm-ffmpeg / webcodecs-*)
 * 在 MonitorSlot 层对外形态一致。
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
import type { SlotStatus } from '../shared/stats';

export type RenderBackend =
  | 'mse'
  | 'webrtc'
  | 'wasm-ffmpeg'
  | 'webcodecs-hw'
  | 'webcodecs-sw';

export type RenderTarget =
  | { kind: 'canvas'; canvas: HTMLCanvasElement }
  | { kind: 'video'; video: HTMLVideoElement };

/**
 * 重新导出标准生命周期类型，调用方无需仅为标注回调类型而导入 `shared/stats`。
 */
export type RenderStatus = SlotStatus;

export interface RenderPipelineStats {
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
  error: PipelineErrorPayload;
}

type Listener<T> = (data: T) => void;

export interface RenderPipeline {
  readonly backend: RenderBackend;

  /**
   * 可选:如果 true,管线自己管理传输层(WebSocket 握手、字节接收、解复用、fMP4 mux
   * 全部内部完成,例如 FLV/MSE Player)。MonitorSlot 会跳过 TransportWorkerClient 的创建,
   * 改为调用 `load(source)` 启动。
   */
  readonly ownsTransport?: boolean;

  /** 绑定到具体的 canvas / video 元素;同一管线只能 attach 一次 */
  attach(target: RenderTarget): Promise<void> | void;
  detach(): void;

  /**
   * 当 ownsTransport === true 时由 MonitorSlot.start() 调用,代替 transport.start(source)。
   * 默认实现 no-op。
   */
  load?(source: SourceOptions): void;
  /**
   * 软暂停（可选）。MonitorSlot.pause() 优先调用此方法，避免销毁式 unload。
   * 同一管线后续可被 resume() 唤醒。
   */
  pause?(): void;
  /**
   * 软恢复（可选）。与 pause() 配对，MonitorSlot.resume() 优先调用。
   */
  resume?(): Promise<void>;
  /** fatal 后原地重建内部媒体资源；不需要恢复的管线可以省略。 */
  recover?(): void;
  /**
   * 硬销毁（可选）。MonitorSlot 仅在 destroy/dispose 时调用；pause 不会触发。
   */
  unload?(): void;

  feedVideoConfig(config: VideoConfig): void;
  feedVideoPacket(packet: VideoPacket): void;
  /** WebSocket 裸 H.264/H.265 Annex-B 字节；由支持裸流的管线直接消费。 */
  feedRawVideoData?(data: Uint8Array): void;
  feedAudioConfig(config: AudioConfig): void;
  feedAudioPacket(packet: AudioPacket): void;

  /** 设置画布大小(MSE 模式下仅影响 video 元素的 CSS 尺寸) */
  resize(size: { w: number; h: number }): void;
  setFitMode(mode: 'contain' | 'stretch'): void;

  /** 显示占位画面（idle / paused / error / no-signal / reconnecting / frozen / buffering）。 */
  renderPlaceholder(status: RenderStatus): void;

  getStats(): RenderPipelineStats;

  /** 取消订阅 */
  on<E extends keyof RenderPipelineEvents>(event: E, listener: Listener<RenderPipelineEvents[E]>): () => void;
  dispose(): void;
}

export class RenderPipelineEmitter {
  private listeners = new Map<keyof RenderPipelineEvents, Set<Listener<unknown>>>();

  on<E extends keyof RenderPipelineEvents>(event: E, listener: Listener<RenderPipelineEvents[E]>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as Listener<unknown>);
    return () => this.listeners.get(event)?.delete(listener as Listener<unknown>);
  }

  protected emit<E extends keyof RenderPipelineEvents>(event: E, data: RenderPipelineEvents[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const l of set) {
      try {
        (l as Listener<RenderPipelineEvents[E]>)(data);
      } catch (err) {
        console.error(`[renderer] listener for ${String(event)} threw`, err);
      }
    }
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }
}
