// 渲染层类型定义：三种渲染管线的统一抽象。
import type { IDemuxer } from '../demuxer/IDemuxer';
import type { VideoConfig, AudioConfig } from '../shared/media';
import type { DecoderAssetOptions, SourceOptions } from '../shared/protocol';

/** 渲染管线支持的模式 */
export type RenderMode = 'mse' | 'webcodecs' | 'wasm';

/** 渲染管线事件 */
export interface RenderPipelineEvents {
  /** 视频解码配置就绪（可用于获取视频尺寸等） */
  videoConfig: VideoConfig;
  /** 音频解码配置就绪 */
  audioConfig: AudioConfig;
  /** 渲染管线错误 */
  error: { code: string; message: string };
  /** 渲染管线已关闭 */
  closed: void;
  /** 渲染管线已准备好播放 */
  ready: void;
}

/** 渲染管线接口：连接解复用器与最终显示 */
export interface IRenderPipeline {
  /** 当前渲染模式 */
  readonly mode: RenderMode;
  /** 输出视频元素（用于显示解码后的画面） */
  readonly videoEl: HTMLVideoElement;
  /** 是否需要外部 <video> 元素 */
  readonly needsExternalVideo: boolean;
  /** 是否使用 MSE 原生解码（MSE 模式下 videoEl.muted 必须为 true 才能自动播放） */
  readonly isMseNative: boolean;

  /**
   * 初始化渲染管线。
   * @param demuxer 外部传入的解复用器，管线负责向其订阅音视频配置和数据事件。
   */
  init(demuxer: IDemuxer): Promise<void>;

  /**
   * 启动渲染管线。
   * MSE 模式下会触发 videoEl.play()。
   */
  start(): Promise<void>;

  /** 停止渲染管线，释放资源。 */
  stop(): void;

  /** 完全销毁渲染管线。 */
  destroy(): void;

  /** 订阅管线事件 */
  on<E extends keyof RenderPipelineEvents>(event: E, listener: (data: RenderPipelineEvents[E]) => void): () => void;
}

export type Listener<T> = (data: T) => void;

/** 渲染管线配置 */
export interface RenderPipelineOptions {
  /** 渲染模式：auto 表示自动选择最佳模式 */
  mode?: RenderMode | 'auto';
  /** 指定使用的视频元素（可选） */
  video?: HTMLVideoElement;
  /** 是否自动播放，默认 true */
  autoPlay?: boolean;
  /** 是否静音播放（MSE 模式下浏览器要求静音才能自动播放） */
  muted?: boolean;
  /** WASM 解码器资源（mode=wasm 时必需） */
  decoderAssets?: DecoderAssetOptions;
  /** 回调：创建 MSE 所需的 MediaSource */
  createMediaSource?: () => MediaSource;
}

/** MSE SourceBuffer 管理接口 */
export interface MseSourceBuffer {
  readonly mimeType: string;
  appendBuffer(data: ArrayBuffer | Uint8Array): void;
  abort(): void;
  remove(start: number, end: number): void;
  readonly buffered: TimeRanges;
  readonly updating: boolean;
}

/** 渲染管线事件发射器基类 */
export abstract class RenderPipelineEmitter {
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
        console.error(`[render:${this.mode}] listener for ${String(event)} threw`, err);
      }
    }
  }

  protected abstract get mode(): RenderMode;
}
