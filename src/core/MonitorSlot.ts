// 单通道编排器：连接传输、解复用、解码和渲染四个阶段。
import { WallRenderer } from '../renderer/WallRenderer';
import { VideoElementRenderer } from '../renderer/VideoElementRenderer';
import type { VideoRenderer } from '../renderer/VideoRenderer';
import { TransportWorkerClient } from './TransportWorkerClient';
import { DecoderWorkerClient } from './DecoderWorkerClient';
import type { SourceOptions } from '../shared/protocol';
import type { VideoConfig, VideoPacket } from '../shared/media';
import type { SlotStats } from '../shared/stats';
import type { DecoderMode } from '../decoder/IDecoder';
import type { DecoderAssetOptions, VideoFitMode } from './wall-types';
import type { TransportWorkerHub } from './TransportWorkerHub';
import type { DecoderWorkerHub } from './DecoderWorkerHub';

export type SlotStatus = SlotStats['status'];

export interface SlotOptions {
  slotId: string;
  /** Existing canvas target, kept for backwards compatibility. */
  canvas?: HTMLCanvasElement;
  /** Jessibuca-compatible WCS target. */
  video?: HTMLVideoElement;
  source: SourceOptions;
  /** Optional width/height for canvas (defaults to canvas client size) */
  size?: { w: number; h: number };
  /** 当前通道的解码策略；默认 auto（硬解优先，失败降级软解）。 */
  decoderMode?: DecoderMode;
  /** How the decoded frame is fitted inside the render target. */
  fitMode?: VideoFitMode;
  autoStart?: boolean;
  decoderAssets?: DecoderAssetOptions;
  transportHub?: TransportWorkerHub;
  decoderHub?: DecoderWorkerHub;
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
 * A single video slot: transport (worker) → decoder (worker) → renderer.
 * This is the building block of the multi-channel wall.
 */
export class MonitorSlot {
  readonly slotId: string;
  readonly canvas: HTMLCanvasElement | null;
  readonly video: HTMLVideoElement | null;
  readonly renderer: VideoRenderer | null;

  private transport: TransportWorkerClient;
  private decoder: DecoderWorkerClient;

  private source: SourceOptions;
  private decoderMode: DecoderMode;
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
    this.decoderMode = opts.decoderMode ?? 'auto';
    this.autoStart = opts.autoStart ?? true;
    this.decoderAssets = opts.decoderAssets;
    this.stats.slotId = opts.slotId;

    const fitMode = opts.fitMode ?? 'contain';
    this.renderer = this.canvas
      ? new WallRenderer(this.canvas, fitMode)
      : this.video
        ? new VideoElementRenderer(this.video, fitMode)
        : null;
    if (this.renderer) {
      if (opts.size) {
        this.renderer.resize(opts.size);
      } else {
        const target = this.canvas ?? this.video!;
        const r = target.getBoundingClientRect();
        this.renderer.resize({ w: Math.max(r.width, 1), h: Math.max(r.height, 1) });
      }
      this.renderer.renderPlaceholder('idle');
    }

    this.transport = new TransportWorkerClient(this.slotId, {
      onOpen: () => this.setStatus('connecting'),
      onClose: () => this.setStatus('error'),
      onVideoConfig: (config) => this.onVideoConfig(config),
      onVideoPacket: (packet) => this.onVideoPacket(packet),
      onStats: (s) => {
        this.stats.transport = s;
        this.emit('stats', this.stats);
      },
      onError: (err) => this.emit('error', err),
    }, opts.transportHub);

    this.decoder = new DecoderWorkerClient(this.slotId, {
      onConfigured: (backend) => {
        // 以 Worker 返回的真实后端更新状态，避免初始默认值覆盖 wasm-ffmpeg。
        this.stats.decoder = {
          backend,
          hwAccelerated: backend === 'webcodecs-hw',
          fps: this.stats.decoder?.fps ?? 0,
          dropped: this.stats.decoder?.dropped ?? 0,
          decodeLatencyMs: this.stats.decoder?.decodeLatencyMs ?? 0,
          queueDepth: this.stats.decoder?.queueDepth ?? 0,
        };
        this.emit('stats', this.stats);
        this.setStatus('buffering');
      },
      onFrame: (frame, pts, dur) => this.onDecodedFrame(frame, pts, dur),
      onStats: (info) => {
        if (!this.stats.decoder) {
          this.stats.decoder = {
            backend: 'webcodecs-hw',
            hwAccelerated: true,
            fps: info.fps,
            dropped: info.dropped,
            decodeLatencyMs: info.decodeLatencyMs,
            queueDepth: 0,
          };
        } else {
          this.stats.decoder.fps = info.fps;
          this.stats.decoder.dropped = info.dropped;
          this.stats.decoder.decodeLatencyMs = info.decodeLatencyMs;
        }
        this.emit('stats', this.stats);
      },
      onError: (err) => this.emit('error', new Error(`[decoder ${err.code}] ${err.message}`)),
    }, opts.decoderHub);

    if (this.autoStart) this.start();
  }

  // ---------- public API ----------
  resize(size: { w: number; h: number }): void {
    this.renderer?.resize(size);
  }

  setFitMode(mode: VideoFitMode): void {
    this.renderer?.setFitMode(mode);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.transport.start(this.source);
  }

  pause(): void {
    // stop sending packets (cheap)
    this.transport.close();
    this.started = false;
    this.setStatus('paused');
  }

  resume(): void {
    this.start();
  }

  destroy(): void {
    this.transport.terminate();
    this.decoder.terminate();
    this.renderer?.dispose();
  }

  on<E extends keyof SlotEvents>(event: E, listener: Listener<SlotEvents[E]>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as Listener<unknown>);
    return () => this.listeners.get(event)?.delete(listener as Listener<unknown>);
  }

  getStats(): SlotStats {
    return { ...this.stats };
  }

  getSource(): SourceOptions { return { ...this.source }; }
  getDecoderMode(): DecoderMode { return this.decoderMode; }

  // ---------- internals ----------
  private setStatus(status: SlotStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.stats.status = status;
    this.updateHealth();
    this.emit('status', status);
    this.emit('stats', this.stats);
    if (status === 'error' || status === 'paused') {
      this.renderer?.renderPlaceholder(status);
    }
  }

  private updateHealth(): void {
    const now = performance.now();
    const sinceLastFrame = now - this.stats.lastFrameAt;
    if (this.status === 'playing' && sinceLastFrame > 5000) {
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
    this.renderer?.setVideoSize(config.codedWidth, config.codedHeight);
    this.emit('videoConfig', config);
    this.decoder.configure(config, this.decoderMode, this.decoderAssets);
  }

  private onVideoPacket(packet: VideoPacket): void {
    if (!this.decoder) {
      console.warn(`[slot ${this.slotId}] received packet but decoder not ready`);
      return;
    }
    this.decoder.decode(packet);
  }

  private onDecodedFrame(frame: VideoFrame, pts: number, dur: number): void {
    this.stats.lastFramePts = pts;
    this.stats.lastFrameAt = performance.now();
    if (this.status !== 'playing') this.setStatus('playing');
    if (this.renderer) {
      try {
        this.renderer.render(frame);
      } catch (error) {
        // Renderers own a frame only after render() returns. Close it here if
        // an upload/render error interrupts that hand-off.
        frame.close();
        this.emit('error', error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    if (!this.emit('frame', { frame, pts, duration: dur })) frame.close();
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
