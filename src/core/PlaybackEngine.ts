/**
 * 单通道编排器:transport(worker)→ pipeline(包含解码 + 渲染)。
 *
 * 与重构前的差异:
 * - 删除对 WallRenderer / VideoElementRenderer 的直接依赖,改持有一个 RenderPipeline。
 * - 删除独立的 DecoderWorkerClient:MSE 管线在内部跳过 DecoderWorker;
 *   WebCodecs / WASM 管线内部按需持有 DecoderWorkerClient。
 * - PlaybackEngineOptions 新增 decoderBackend 字段,决定管线类型。
 * - 订阅 pipeline 的 `state` 事件作为权威状态机;不再从 buffering/playing 手写推断。
 */

import { TransportWorkerClient, type TransportWorkerHandlers } from './TransportWorkerClient';
import { PipelinePlaybackSession, TransportPlaybackSession, type PlaybackSession } from './PlaybackSession';
import { AudioEngine } from '../audio/AudioEngine';
import type { AudioMode } from '../audio/types';
import { createRenderPipeline } from '../renderer/RendererPipelineFactory';
import type { PipelineErrorPayload, RenderBackend, RenderPipeline, RenderTarget } from '../renderer/types';
import type { SourceOptions, DecoderAssetOptions } from '../shared/protocol';
import type { VideoConfig, VideoPacket, AudioConfig, AudioPacket } from '../shared/media';
import { snapshotPlayerStats, type PlayerStats } from '../shared/stats';
import { ErrorCode, classifyError, type PipelineError } from '../shared/error-code';
import type { MsePlaybackOptions, VideoFitMode } from './PlayerOptions';
import type { StreamEndPayload } from '../shared/stream-end';
import type { WebRtcControl } from '../renderer/WebRtcControlChannel';
import type { RenderPipelineEvents } from '../renderer/types';

type PlayerStatus = PlayerStats['status'];

interface PlaybackEngineOptions {
  playerId: string;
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
  /** 是否主动追赶 MSE 直播延迟。 */
  liveBufferLatencyChasing?: boolean;
  /** MSE 后端的直播缓冲/低延迟策略。 */
  mse?: MsePlaybackOptions;
  decoderAssets?: DecoderAssetOptions;
  /** 播放器初始音频状态；MSE/WebRTC 原生音轨与 WASM PCM 共用此出口。 */
  muted?: boolean;
  volume?: number;
  audioMode?: AudioMode;
}

type Listener<T> = (data: T) => void;

interface PlaybackEngineEvents {
  controlChange: RenderPipelineEvents['controlChange'];
  /** 管线确认实际生效的渲染后端；降级或候选切换后可能变化。 */
  configured: { backend: RenderBackend };
  status: PlayerStatus;
  stats: PlayerStats;
  error: PipelineErrorPayload;
  rawFlvPts: number;
  streamEnd: StreamEndPayload;
}

/**
 * 单个播放引擎：传输（Worker）→ 渲染管线（解码 + 渲染）。
 * 这是多通道视频墙的基本单元。
 */
export class PlaybackEngine {
  readonly playerId: string;
  readonly canvas: HTMLCanvasElement | null;
  readonly video: HTMLVideoElement | null;
  readonly pipeline: RenderPipeline;
  readonly audio: AudioEngine;

  private readonly session: PlaybackSession;

  private source: SourceOptions;
  private decoderBackend: RenderBackend | 'auto';
  private status: PlayerStatus = 'idle';
  private readonly decoderAssets?: DecoderAssetOptions;
  private started = false;
  private destroyed = false;
  private statsTimer: ReturnType<typeof setInterval> | null = null;

  private stats: PlayerStats = {
    playerId: '',
    lastFramePts: 0,
    lastFrameAt: 0,
    status: 'idle',
    health: 'healthy',
  };

  private listeners = new Map<keyof PlaybackEngineEvents, Set<Listener<unknown>>>();

  constructor(opts: PlaybackEngineOptions) {
    this.playerId = opts.playerId;
    if (opts.canvas && opts.video) {
      throw new Error('PlaybackEngine accepts only one render target');
    }
    this.canvas = opts.canvas ?? null;
    this.video = opts.video ?? null;
    this.source = opts.source;
    this.decoderBackend = opts.decoderBackend ?? 'auto';
    this.decoderAssets = opts.decoderAssets;
    this.audio = new AudioEngine({
      muted: opts.muted,
      volume: opts.volume,
      mode: opts.audioMode,
      onError: (error) => this.emit('error', {
        code: ErrorCode.WS_FLV_DECODE_ERROR,
        severity: classifyError(ErrorCode.WS_FLV_DECODE_ERROR),
        fatal: false,
        message: error.message,
        detail: error,
      }),
    });

    const fitMode = opts.fitMode ?? 'contain';

    // 构造 RenderTarget
    const target: RenderTarget | null = this.canvas
      ? { kind: 'canvas', canvas: this.canvas }
      : this.video
        ? { kind: 'video', video: this.video }
        : null;

    if (!target) {
      throw new Error('PlaybackEngine: either canvas or video element is required');
    }

    this.pipeline = createRenderPipeline({
      playerId: this.playerId,
      backend: this.decoderBackend,
      target,
      assets: this.decoderAssets,
      decoderMode: opts.decoderMode ?? 'auto',
      useVideoRender: opts.useVideoRender ?? false,
      source: opts.source,
      videoBuffer: opts.videoBuffer,
      isLive: opts.isLive,
      liveBufferLatencyChasing: opts.liveBufferLatencyChasing,
      mse: opts.mse,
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

    // 关键分流:如果管线自己管理传输(例如 MSE Player),就不创建 TransportWorkerClient,
    // 也不监听 videoConfig/videoPacket;一切由 pipeline.load(source) 内部启动。
    const selfManaged = this.pipeline.ownsTransport === true;
    if (!selfManaged) {
      const transport = new TransportWorkerClient(this.playerId, {
        onOpen: () => {
          this.pipeline.resetRawAudio?.();
          if (this.source.rawPacketParser) {
            this.stats.transport = undefined;
            this.stats.media = undefined;
          }
          this.setStatus('connecting');
        },
        onClose: (event) => {
          this.pipeline.resetRawAudio?.();
          if (this.started) {
            this.emit('streamEnd', {
              reason: 'remote-close',
              protocol: this.source.protocol,
              graceful: event.wasClean && event.code === 1000,
              closeCode: event.code,
              message: event.reason,
              willReconnect: event.willReconnect,
            });
          }
          if (this.started) this.setStatus('error');
        },
        onRawVideoData: (data) => this.onRawVideoData(data),
        onVideoConfig: (config) => this.onVideoConfig(config),
        onVideoPacket: (packet) => this.onVideoPacket(packet),
        onAudioConfig: (config) => this.onAudioConfig(config),
        onAudioPacket: (packet) => this.onAudioPacket(packet),
        onStats: (s) => {
          this.stats.transport = s;
        },
        onError: (err) => this.emit('error', err),
      } satisfies TransportWorkerHandlers);
      this.session = new TransportPlaybackSession(transport);
    } else {
      this.session = new PipelinePlaybackSession(this.pipeline);
    }

    // 监听管线内部事件,转换成 PlaybackEngine 的 stats
    this.pipeline.on('configured', ({ backend }) => {
      this.stats.decoder = {
        backend,
        hwAccelerated: backend === 'webcodecs-hw',
        fps: this.stats.decoder?.fps ?? 0,
        dropped: this.stats.decoder?.dropped ?? 0,
      };
      this.emit('configured', { backend });
    });
    this.pipeline.on('frame', ({ pts }) => {
      if (this.canvas && this.stats.media) {
        this.stats.media.framesRendered = (this.stats.media.framesRendered ?? 0) + 1;
      }
      this.stats.lastFramePts = pts;
      this.stats.lastFrameAt = performance.now();
      if (this.status !== 'playing') {
        this.setStatus('playing');
      }
    });
    this.pipeline.on('rawFlvPts', (pts) => this.emit('rawFlvPts', pts));
    this.pipeline.on('streamEnd', (event) => this.emit('streamEnd', event));
    this.pipeline.on('controlChange', (event) => this.emit('controlChange', event));
    this.pipeline.on('state', ({ status, error }) => {
      // 权威状态机由管线维护，播放实例只负责反映状态。
      this.setStatus(status, error);
    });
    this.pipeline.on('error', (err) => {
      if (err.fatal) {
        // fatal 后停止上游，避免继续向失效的 MSE/解码器实例传输数据。
        this.session.stop();
        this.started = false;
      }
      const code = err.code;
      this.stats.lastError = {
        code,
        severity: err.severity ?? classifyError(code),
        message: err.message,
        detail: err.detail,
      };
      this.emit('error', { ...err, code, severity: err.severity ?? classifyError(code) });
    });
    this.statsTimer = setInterval(() => this.emitStats(), 1_000);
  }

  start(): void {
    if (this.started) return;
    this.pipeline.recover?.();
    this.started = true;
    this.startCurrentSource();
  }

  /**
   * 替换播放源。正在播放时由底层传输/管线清理旧连接后重启，
   * 避免 Player 状态与实际传输源不一致。
   */
  replaceSource(source: SourceOptions): void {
    this.stats.media = undefined;
    this.source = source;
    if (this.started) this.startCurrentSource();
  }

  private startCurrentSource(): void {
    try {
      this.session.start(this.source);
    } catch (error) {
      this.started = false;
      this.emit('error', {
        code: ErrorCode.PIPELINE_DISPOSED,
        severity: classifyError(ErrorCode.PIPELINE_DISPOSED),
        fatal: true,
        message: `[${this.playerId}] failed to start playback session: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  pause(): void {
    this.pipeline.resetRawAudio?.();
    const resumable = this.session.pause();
    if (!resumable) {
      this.started = false;
    }
    this.setStatus('paused');
  }

  /**
   * 候选路接管后的本地休眠：停止当前传输和解码，但保留播放源与引擎实例。
   * 后续 resume() 会用原播放源重新启动，因此只影响浏览器本地连接，不会通知平台停止共享设备流。
   */
  suspend(): void {
    this.pipeline.resetRawAudio?.();
    this.session.stop();
    this.started = false;
    this.setStatus('paused');
  }

  resume(): void {
    if (!this.started) {
      this.start();
      return;
    }
    void this.session.resume();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.statsTimer !== null) clearInterval(this.statsTimer);
    this.statsTimer = null;
    this.session.destroy();
    this.pipeline.dispose();
    this.audio.close();
    this.listeners.clear();
  }

  setMuted(muted: boolean): void {
    this.audio.setMuted(muted);
  }

  setVolume(volume: number): void {
    this.audio.setVolume(volume);
  }

  on<E extends keyof PlaybackEngineEvents>(event: E, listener: Listener<PlaybackEngineEvents[E]>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as Listener<unknown>);
    return () => this.listeners.get(event)?.delete(listener as Listener<unknown>);
  }

  getStats(): PlayerStats {
    // 合并管线的运行时 fps / dropped 统计。
    const ps = this.pipeline.getStats();
    const media = this.pipeline.ownsTransport ? { ...ps.media } : { ...this.stats.media, ...ps.media };
    if (this.video?.videoWidth) {
      media.width = this.video.videoWidth;
      media.height = this.video.videoHeight;
    }
    if (this.source.protocol === 'ws-h264') media.videoCodec = 'H.264';
    if (this.source.protocol === 'ws-h265') media.videoCodec = 'H.265';
    if (this.source.protocol === 'mp4') media.audioPath = 'native';
    else media.audioPath = this.audio.currentPath;
    this.stats.media = media;
    this.stats.webRtcAudio = ps.webRtcAudio;
    if (this.stats.decoder) {
      this.stats.decoder.fps = ps.fps;
      this.stats.decoder.dropped = ps.dropped;
    }
    return snapshotPlayerStats(this.stats);
  }

  getSource(): SourceOptions { return { ...this.source }; }
  getPipeline(): RenderPipeline { return this.pipeline; }

  /** 返回当前 WebRTC 管线的通用控制句柄，MSE 等管线返回 null。 */
  getWebRtcControl(): WebRtcControl | null {
    return this.pipeline.getControl?.() ?? null;
  }

  // ---------- 内部实现 ----------

  private setStatus(status: PlayerStatus, error?: PipelineError): void {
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
    const { codedWidth: width, codedHeight: height } = config;
    this.stats.media = { ...this.stats.media, videoCodec: config.codec, width, height };
    // 让画布的内在宽高比与视频一致，等比/拉伸可以在 CSS 层即时切换。
    if (this.canvas && width > 0 && height > 0) {
      const scale = Math.min(1, this.canvas.clientWidth / width, this.canvas.clientHeight / height);
      if (scale > 0) this.pipeline.resize({ w: Math.max(1, Math.round(width * scale)), h: Math.max(1, Math.round(height * scale)) });
    }
    this.pipeline.feedVideoConfig(config);
  }

  private onRawVideoData(data: Uint8Array): void {
    if (!this.pipeline.feedRawVideoData) {
      this.emit('error', {
        code: ErrorCode.PROTOCOL_UNSUPPORTED,
        severity: classifyError(ErrorCode.PROTOCOL_UNSUPPORTED),
        fatal: true,
        message: 'Raw Annex-B pipeline is unavailable',
      });
      return;
    }
    this.pipeline.feedRawVideoData(data);
  }

  private onVideoPacket(packet: VideoPacket): void {
    this.emit('rawFlvPts', packet.pts);
    this.pipeline.feedVideoPacket(packet);
  }

  private onAudioConfig(config: AudioConfig): void {
    this.stats.media = {
      ...this.stats.media, audioCodec: config.codec,
      audioSampleRate: config.sampleRate, audioChannels: config.numberOfChannels,
    };
    if (!this.source.receiveAudio) return;
    this.pipeline.feedAudioConfig(config);
  }

  private onAudioPacket(packet: AudioPacket): void {
    if (!this.source.receiveAudio) return;
    this.pipeline.feedAudioPacket(packet);
  }

  private emit<E extends keyof PlaybackEngineEvents>(event: E, data: PlaybackEngineEvents[E]): boolean {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return false;
    for (const l of set) {
      try {
        (l as Listener<PlaybackEngineEvents[E]>)(data);
      } catch (err) {
        console.error(`[engine ${this.playerId}] listener for ${String(event)} threw`, err);
      }
    }
    return true;
  }

  private emitStats(): void {
    if (this.destroyed) return;
    this.updateHealth();
    this.emit('stats', this.getStats());
  }
}
