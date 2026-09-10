/**
 * 渲染管线统一抽象:把"解码 + 渲染"合并成一个对象,使三种后端(mse / wasm-ffmpeg / webcodecs-*)
 * 在 MonitorSlot 层对外形态一致。
 *
 * 设计要点:
 * - RenderTarget 用 kind 区分 canvas 和 video 元素;具体管线自行决定是否支持某类 target。
 * - feedVideoConfig / feedVideoPacket 直接消费 transport.worker 解复用后的产物(FLV demuxer 输出),
 *   MSE 管线内部完成 fMP4 mux,wasm/webcodecs 管线内部转发到 DecoderWorker。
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
 * Re-export of the canonical lifecycle so consumers don't need to import from
 * `shared/stats` just to type a callback.
 */
export type RenderStatus = SlotStatus;

export interface RenderPipelineStats {
  backend: RenderBackend;
  /** 当前目标元素是否已经绘制过至少一帧 */
  rendered: boolean;
  /** 解码后端专有 fps(wasm/webcodecs);MSE 通过 video.getVideoPlaybackQuality() 估算 */
  fps: number;
  /** 因背压/编码切换/丢帧累计 */
  dropped: number;
  /** MSE 专属:SourceBuffer 中缓冲区相对 currentTime 的时长(秒) */
  bufferAheadSec: number;
}

/**
 * Structured pipeline error. `severity` defaults to `classifyError(code)`
 * when not provided.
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
  /** A self-managed pipeline selected a lower-compatibility fallback backend. */
  fallback: { from: RenderBackend; to: RenderBackend; code: ErrorCode; message: string };
  frame: { pts: number; duration: number };
  buffering: void;
  playing: void;
  /**
   * Authoritative state-machine emission. Listeners (UI, dashboards) should
   * subscribe here rather than infer transitions from `buffering` / `playing`.
   * `error` is set when the transition is caused by a structured error.
   */
  state: { status: RenderStatus; error?: PipelineError };
  error: PipelineErrorPayload;
}

type Listener<T> = (data: T) => void;

export interface RenderPipeline {
  readonly backend: RenderBackend;

  /**
   * 可选:如果 true,管线自己管理传输层(WebSocket 握手、字节接收、解复用、fMP4 mux
   * 全部内部完成,例如 mpegts.js)。MonitorSlot 会跳过 TransportWorkerClient 的创建,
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
   * 当 ownsTransport === true 时由 MonitorSlot.pause() 调用,代替 transport.close()。
   * 默认实现 no-op。
   */
  unload?(): void;

  feedVideoConfig(config: VideoConfig): void;
  feedVideoPacket(packet: VideoPacket): void;
  feedAudioConfig(config: AudioConfig): void;
  feedAudioPacket(packet: AudioPacket): void;

  /** 设置画布大小(MSE 模式下仅影响 video 元素的 CSS 尺寸) */
  resize(size: { w: number; h: number }): void;
  setFitMode(mode: 'contain' | 'stretch'): void;

  /** 显示占位画面(idle / paused / error / no-signal / reconnecting / frozen / buffering) */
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
