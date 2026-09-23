/**
 * 单通道编排器:transport(worker)→ pipeline(包含解码 + 渲染)。
 *
 * 与重构前的差异:
 * - 删除对 WallRenderer / VideoElementRenderer 的直接依赖,改持有一个 RenderPipeline。
 * - 删除独立的 DecoderWorkerClient:MSE 管线在内部跳过 DecoderWorker;
 *   WebCodecs / WASM 管线内部按需持有 DecoderWorkerClient。
 * - SlotOptions 新增 decoderBackend 字段,决定管线类型。
 * - 订阅 pipeline 的 `state` 事件作为权威状态机;不再从 buffering/playing 手写推断。
 */

import { TransportWorkerClient } from './TransportWorkerClient';
import { AudioEngine } from '../audio/AudioEngine';
import type { AudioMode } from '../audio/types';
import { createRenderPipeline } from '../renderer/RendererPipelineFactory';
import type { RenderBackend, RenderPipeline, RenderTarget } from '../renderer/types';
import type { SourceOptions, DecoderAssetOptions } from '../shared/protocol';
import type { VideoConfig, VideoPacket, AudioConfig, AudioPacket } from '../shared/media';
import type { SlotStats } from '../shared/stats';
import { ErrorCode, classifyError, type PipelineError } from '../shared/error-code';
import type { VideoFitMode } from './wall-types';
import type { TransportWorkerHub } from './TransportWorkerHub';

export type SlotStatus = SlotStats['status'];

export interface SlotOptions {
  slotId: string;
  /** 为向后兼容保留的现有 canvas 目标。 */
  canvas?: HTMLCanvasElement;
  /** 兼容 Jessibuca 的 WCS 目标。 */
  video?: HTMLVideoElement;
  source: SourceOptions;
  /** canvas 的可选宽高（默认为 canvas 客户端尺寸）。 */
  size?: { w: number; h: number };
  /** 解码/渲染后端：'auto' | 'mse' | 'webrtc' | 'wasm-ffmpeg' | 'webcodecs-hw' | 'webcodecs-sw'。 */
  decoderBackend?: RenderBackend | 'auto';
  /** WebCodecs 专用:'auto' | 'hardware' | 'software' */
  decoderMode?: 'auto' | 'hardware' | 'software';
  /** WebCodecs 专用:把 VideoFrame 推给 <video>(jessibuca wcsUseVideoRender) */
  useVideoRender?: boolean;
  /** 解码帧在渲染目标中的适配方式。 */
  fitMode?: VideoFitMode;
  /** MSE 直播延迟目标（秒）。 */
  videoBuffer?: number;
  /** 是否为直播流。 */
  isLive?: boolean;
  autoStart?: boolean;
  decoderAssets?: DecoderAssetOptions;
  transportHub?: TransportWorkerHub;
  /** 播放器初始音频状态；MSE/WebRTC 原生音轨与 WASM PCM 共用此出口。 */
  muted?: boolean;
  volume?: number;
  audioMode?: AudioMode;
}

type Listener<T> = (data: T) => void;

interface SlotEvents {
  status: SlotStatus;
  stats: SlotStats;
  error: Error;
  videoConfig: VideoConfig;
  frame: { frame: VideoFrame; pts: number; duration: number };
}

/**
 * 单个视频槽位：传输（Worker）→ 渲染管线（解码 + 渲染）。
 * 这是多通道视频墙的基本单元。
 */
export class MonitorSlot {
  readonly slotId: string;
  readonly canvas: HTMLCanvasElement | null;
  readonly video: HTMLVideoElement | null;
  readonly pipeline: RenderPipeline;
  readonly audio: AudioEngine;

  /**
   * ownsTransport=true 的管线(例如 mpegts.js)自己管理 WebSocket / FLV 字节 / 解复用,
   * 此时 transport 为 null,start/pause/destroy 都直接走 pipeline.load/unload。
   */
  private transport: TransportWorkerClient | null;

  private source: SourceOptions;
  private decoderBackend: RenderBackend | 'auto';
  private status: SlotStatus = 'idle';
  private readonly autoStart: boolean;
  private readonly decoderAssets?: DecoderAssetOptions;
  private started = false;

  private stats: SlotStats = {
    slotId: '',
    lastFramePts: 0,
    lastFrameAt: 0,
    status: 'idle',
    health: 'healthy',
  };

  private listeners = new Map<keyof SlotEvents, Set<Listener<unknown>>>();

  constructor(opts: SlotOptions) {
    this.slotId = opts.slotId;
    if (opts.canvas && opts.video) {
      throw new Error('MonitorSlot accepts only one render target');
    }
    this.canvas = opts.canvas ?? null;
    this.video = opts.video ?? null;
    this.source = opts.source;
    this.decoderBackend = opts.decoderBackend ?? 'auto';
    this.autoStart = opts.autoStart ?? true;
    this.decoderAssets = opts.decoderAssets;
    this.audio = new AudioEngine({
      muted: opts.muted,
      volume: opts.volume,
      mode: opts.audioMode,
      onError: (error) => this.emit('error', error),
    });

    const fitMode = opts.fitMode ?? 'contain';

    // 构造 RenderTarget
    const target: RenderTarget | null = this.canvas
      ? { kind: 'canvas', canvas: this.canvas }
      : this.video
        ? { kind: 'video', video: this.video }
        : null;

    if (!target) {
      throw new Error('MonitorSlot: either canvas or video element is required');
    }

    this.pipeline = createRenderPipeline({
      slotId: this.slotId,
      backend: this.decoderBackend,
      target,
      assets: this.decoderAssets,
      decoderMode: opts.decoderMode ?? 'auto',
      useVideoRender: opts.useVideoRender ?? false,
      source: opts.source,
      videoBuffer: opts.videoBuffer,
      isLive: opts.isLive,
      audio: this.audio,
    });
    void this.pipeline.attach(target);

    if (opts.size) {
      this.pipeline.resize(opts.size);
    } else {
      const dom = this.canvas ?? this.video!;
      const r = dom.getBoundingClientRect();
      this.pipeline.resize({ w: Math.max(r.width, 1), h: Math.max(r.height, 1) });
    }
    this.pipeline.setFitMode(fitMode);
    this.pipeline.renderPlaceholder('idle');

    // 关键分流:如果管线自己管理传输(例如 mpegts.js),就不创建 TransportWorkerClient,
    // 也不监听 videoConfig/videoPacket;一切由 pipeline.load(source) 内部启动。
    const selfManaged = this.pipeline.ownsTransport === true;
    if (!selfManaged) {
      this.transport = new TransportWorkerClient(this.slotId, {
        onOpen: () => this.setStatus('connecting'),
        onClose: () => this.setStatus('error'),
        onVideoConfig: (config) => this.onVideoConfig(config),
        onVideoPacket: (packet) => this.onVideoPacket(packet),
        onAudioConfig: (config) => this.onAudioConfig(config),
        onAudioPacket: (packet) => this.onAudioPacket(packet),
        onStats: (s) => {
          this.stats.transport = s;
          this.emit('stats', this.stats);
        },
        onError: (err) => this.emit('error', err),
      }, opts.transportHub);
    } else {
      // 用一个 stub 占位,start/pause/destroy 时跳过即可。
      this.transport = null;
    }

    // 监听管线内部事件,转换成 MonitorSlot 的 stats
    this.pipeline.on('configured', ({ backend }) => {
      this.stats.decoder = {
        backend,
        hwAccelerated: backend === 'webcodecs-hw',
        fps: this.stats.decoder?.fps ?? 0,
        dropped: this.stats.decoder?.dropped ?? 0,
        decodeLatencyMs: this.stats.decoder?.decodeLatencyMs ?? 0,
        queueDepth: this.stats.decoder?.queueDepth ?? 0,
      };
      this.emit('stats', this.stats);
    });
    this.pipeline.on('frame', ({ pts }) => {
      this.stats.lastFramePts = pts;
      this.stats.lastFrameAt = performance.now();
      if (this.status === 'no-signal' || this.status === 'frozen') {
        this.setStatus('playing');
      }
    });
    this.pipeline.on('state', ({ status, error }) => {
      // 权威状态机由管线维护，槽位只负责反映状态。
      this.setStatus(status, error);
    });
    this.pipeline.on('error', (err) => {
      if (err.fatal) {
        // 自管理管线已耗尽自身的恢复路径。将槽位置为终态后，
        // 后续 resume()/connect() 仍可重新启动管线。
        this.started = false;
      }
      const code = (err.code as ErrorCode) ?? ErrorCode.PIPELINE_DISPOSED;
      this.stats.lastError = {
        code,
        severity: err.severity ?? classifyError(code),
        message: err.message,
        detail: err.detail,
      };
      this.emit('error', new Error(`[${code}] ${err.message}`));
      this.emit('stats', this.stats);
    });
    if (this.autoStart) this.start();
  }

  // ---------- 公开 API ----------

  resize(size: { w: number; h: number }): void {
    this.pipeline.resize(size);
  }

  setFitMode(mode: VideoFitMode): void {
    this.pipeline.setFitMode(mode);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.startCurrentSource();
  }

  /**
   * 替换播放源。正在播放时由底层传输/管线清理旧连接后重启，
   * 避免 Player 状态与实际传输源不一致。
   */
  replaceSource(source: SourceOptions): void {
    this.source = source;
    if (this.started) this.startCurrentSource();
  }

  private startCurrentSource(): void {
    if (this.transport) {
      this.transport.start(this.source);
    } else if (this.pipeline.load) {
      this.pipeline.load(this.source);
    } else {
      this.emit('error', new Error(`[${this.slotId}] no transport and no pipeline.load()`));
    }
  }

  pause(): void {
    if (this.transport) {
      this.transport.close();
    } else if (this.pipeline.pause) {
      this.pipeline.pause();
    } else if (this.pipeline.unload) {
      this.pipeline.unload();
    }
    this.setStatus('paused');
  }

  resume(): void {
    if (this.pipeline.resume) {
      void this.pipeline.resume();
      if (this.status !== 'error' && this.status !== 'frozen') {
        this.setStatus('playing');
      }
      return;
    }
    this.start();
  }

  destroy(): void {
    if (this.transport) {
      this.transport.terminate();
    }
    this.pipeline.dispose();
    this.audio.close();
  }

  setMuted(muted: boolean): void {
    this.audio.setMuted(muted);
  }

  setVolume(volume: number): void {
    this.audio.setVolume(volume);
  }

  on<E extends keyof SlotEvents>(event: E, listener: Listener<SlotEvents[E]>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as Listener<unknown>);
    return () => this.listeners.get(event)?.delete(listener as Listener<unknown>);
  }

  getStats(): SlotStats {
    // 合并管线的运行时统计(MSE fps / dropped / bufferAheadSec)
    const ps = this.pipeline.getStats();
    if (this.stats.decoder) {
      this.stats.decoder.fps = ps.fps;
      this.stats.decoder.dropped = ps.dropped;
    }
    return { ...this.stats };
  }

  getSource(): SourceOptions { return { ...this.source }; }
  getDecoderBackend(): RenderBackend | 'auto' { return this.decoderBackend; }
  getPipeline(): RenderPipeline { return this.pipeline; }

  // ---------- 内部实现 ----------

  private setStatus(status: SlotStatus, error?: PipelineError): void {
    if (this.status === status && !error) return;
    this.status = status;
    this.stats.status = status;
    if (error) {
      this.stats.lastError = error;
    } else if (status === 'playing' || status === 'buffering') {
      // 成功转换后清除之前的错误，便于监控面板区分历史故障和当前故障。
      this.stats.lastError = undefined;
    }
    this.updateHealth();
    this.emit('status', status);
    this.emit('stats', this.stats);
    if (status === 'error' || status === 'paused' || status === 'no-signal'
      || status === 'reconnecting' || status === 'frozen' || status === 'buffering'
      || status === 'connecting' || status === 'idle') {
      this.pipeline.renderPlaceholder(status);
    }
  }

  private updateHealth(): void {
    const now = performance.now();
    const sinceLastFrame = now - this.stats.lastFrameAt;
    if (this.status === 'playing' && this.stats.lastFrameAt > 0 && sinceLastFrame > 5000) {
      this.stats.health = 'critical';
      this.setStatus('no-signal');
      return;
    }
    if (this.stats.decoder && this.stats.decoder.fps < 5 && this.status === 'playing') {
      this.stats.health = 'warning';
    } else {
      this.stats.health = 'healthy';
    }
  }

  private onVideoConfig(config: VideoConfig): void {
    this.emit('videoConfig', config);
    this.pipeline.feedVideoConfig(config);
  }

  private onVideoPacket(packet: VideoPacket): void {
    this.pipeline.feedVideoPacket(packet);
  }

  private onAudioConfig(config: AudioConfig): void {
    if (!this.source.receiveAudio) return;
    this.pipeline.feedAudioConfig(config);
  }

  private onAudioPacket(packet: AudioPacket): void {
    if (!this.source.receiveAudio) return;
    this.pipeline.feedAudioPacket(packet);
  }

  private emit<E extends keyof SlotEvents>(event: E, data: SlotEvents[E]): boolean {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return false;
    for (const l of set) {
      try {
        (l as Listener<SlotEvents[E]>)(data);
      } catch (err) {
        console.error(`[slot ${this.slotId}] listener for ${String(event)} threw`, err);
      }
    }
    return true;
  }
}
