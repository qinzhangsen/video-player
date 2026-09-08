// 渲染管线工厂：根据配置、浏览器能力和视频编码自动选择最佳渲染模式。
//
// 模式选择策略：
//   mode='mse'
//     → MseRendererPipeline（浏览器硬解，CPU 最省，适合长稳 H.264 直播流）
//   mode='webcodecs'
//     → WebCodecsRendererPipeline（浏览器硬件解码 + 手动渲染，适合需要逐帧处理的场景）
//   mode='wasm'
//     → WasmRendererPipeline（FFmpeg 软件解码，CPU 占用高，支持更多编码格式）
//   mode='auto'（默认）
//     → 按以下顺序探测：
//       1. 尝试 MSE（video/x-flv 支持 → mse）
//       2. 探测 WebCodecs VideoDecoder（→ webcodecs）
//       3. 兜底 WASM（→ wasm）
//     自动降级：
//       MSE 不支持 HEVC 某些 profile 时自动切 WebCodecs/WASM
//       WebCodecs 不支持某编码时自动切 WASM
import type { VideoConfig } from '../shared/media';
import type { DecoderAssetOptions } from '../shared/protocol';
import type { RenderMode, RenderPipelineOptions, IRenderPipeline } from './types';
import { MseRendererPipeline } from './MseRendererPipeline';
import { WebCodecsRendererPipeline } from './WebCodecsRendererPipeline';
import { WasmRendererPipeline } from './WasmRendererPipeline';
import { probeConfigSupport } from '../decoder/DecoderProbe';

export interface RendererPipelineFactoryOptions extends RenderPipelineOptions {
  /** 强制渲染模式，不自动降级。默认 'auto'。 */
  mode?: RenderMode | 'auto';
  /** WASM 解码器资源路径（mode=wasm 或 auto 时可能需要） */
  decoderAssets?: DecoderAssetOptions;
}

/** 创建渲染管线实例 */
export function createRenderPipeline(options: RendererPipelineFactoryOptions = {}): IRenderPipeline {
  const mode = options.mode ?? 'auto';
  const assets = options.decoderAssets;

  if (mode !== 'auto') {
    return _createPipeline(mode, options);
  }

  // auto 模式：按质量/性能优先级选择
  // 优先 MSE（CPU 最省），其次 WebCodecs（硬件解码），最后 WASM（软件兜底）
  return new AutoFallbackPipeline({ ...options, mode: 'mse', decoderAssets: assets });
}

function _createPipeline(mode: RenderMode, options: RenderPipelineOptions): IRenderPipeline {
  switch (mode) {
    case 'mse':
      return new MseRendererPipeline(options);
    case 'webcodecs':
      return new WebCodecsRendererPipeline(options);
    case 'wasm':
      return new WasmRendererPipeline({ ...options, decoderAssets: (options as any).decoderAssets });
    default:
      throw new Error(`Unknown render mode: ${mode}`);
  }
}

/**
 * 自动降级管线：在 MSE → WebCodecs → WASM 之间依次尝试。
 *
 * 行为：
 * 1. 优先创建 MseRendererPipeline 并探测浏览器支持。
 * 2. 若 MSE 失败（如 HEVC 不支持），自动切换到 WebCodecs。
 * 3. 若 WebCodecs 失败（如某编码不支持），自动切换到 WASM。
 * 4. 若 WASM 也失败，报最终错误。
 */
class AutoFallbackPipeline {
  readonly mode: RenderMode = 'auto';
  readonly needsExternalVideo: boolean;
  readonly isMseNative: boolean;
  readonly videoEl: HTMLVideoElement;

  private _current: IRenderPipeline | null = null;
  private _fallbackQueue: RenderMode[];
  private _options: RendererPipelineFactoryOptions;
  private _destroyed = false;
  private _listeners = new Map<string, Set<Function>>();

  constructor(options: RendererPipelineFactoryOptions) {
    this._options = options;
    this._fallbackQueue = ['mse', 'webcodecs', 'wasm'];
    this._videoEl = options.video ?? document.createElement('video');
    this.needsExternalVideo = false;
    this.isMseNative = false;
  }

  get videoEl() { return this._videoEl; }

  async init(demuxer: import('../demuxer/IDemuxer').IDemuxer): Promise<void> {
    await this._tryNext(demuxer);
  }

  private async _tryNext(demuxer: import('../demuxer/IDemuxer').IDemuxer): Promise<void> {
    if (this._destroyed || this._fallbackQueue.length === 0) {
      this._emit('error', { code: 'NO_RENDERER', message: 'All render modes failed' });
      return;
    }

    const mode = this._fallbackQueue.shift()!;
    const pipeline = _createPipeline(mode, {
      ...this._options,
      video: this._videoEl,
    });
    this._current = pipeline;

    // 转发事件
    pipeline.on('videoConfig', (config) => this._emit('videoConfig', config));
    pipeline.on('audioConfig', (config) => this._emit('audioConfig', config));
    pipeline.on('error', (err) => {
      if (this._destroyed) return;
      console.warn(`[render:auto] ${mode} failed: ${err.message}, trying next...`);
      pipeline.destroy();
      this._tryNext(demuxer);
    });
    pipeline.on('ready', () => {
      this._emit('ready');
    });
    pipeline.on('closed', () => {
      if (!this._destroyed) this._emit('closed', undefined as any);
    });

    try {
      await pipeline.init(demuxer);
    } catch (err) {
      pipeline.destroy();
      if (!this._destroyed) {
        console.warn(`[render:auto] ${mode} init failed`, err);
        this._tryNext(demuxer);
      }
    }
  }

  async start(): Promise<void> {
    await this._current?.start();
  }

  stop(): void {
    this._current?.stop();
  }

  destroy(): void {
    this._destroyed = true;
    this._current?.destroy();
    this._listeners.clear();
  }

  on<E extends keyof import('./types').RenderPipelineEvents>(
    event: E,
    listener: import('./types').Listener<import('./types').RenderPipelineEvents[E]>
  ): () => void {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event)!.add(listener);
    return () => this._listeners.get(event)?.delete(listener);
  }

  private _emit<E extends keyof import('./types').RenderPipelineEvents>(
    event: E,
    data: import('./types').RenderPipelineEvents[E]
  ): void {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const l of set) {
      try { (l as any)(data); } catch { /* ignore */ }
    }
  }
}
