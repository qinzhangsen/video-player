/**
 * Player:jessibuca 风格的实例化单路播放器。
 *
 * 用法:
 * ```ts
 * const player = new Player({ container: '#app', isLive: true, decoderBackend: 'mse' });
 * player.play('wss://.../cam01.flv');
 * player.on('play', () => ...);
 * player.on('error', (err, code) => ...);
 * player.screenshot('cam01');     // 截图下载
 * player.startRecord('cam01');    // 开始录像
 * player.stopRecord();            // 停止录像(下载)
 * player.mute();                  // 静音
 * player.setVolume(0.5);          // 调音量
 * player.setRotate(90);           // 旋转
 * player.setScale(1.5);           // 缩放
 * player.fullscreen();            // 进入全屏
 * player.quitFullscreen();        // 退出全屏
 * player.destroy();
 * ```
 *
 * 内部:
 * - 维护一个 PlaybackEngine 实例（MSE 路径自管理传输，WebCodecs/WASM 路径由 Player 持有 video/canvas）。
 * - PlayerInternals 跟踪状态/心跳/录像,跨多个状态。
 * - 水印通过内部简单实现提供,不依赖UI模块。
 *
 * 共享资源:
 * - 多个 Player 实例共享底层 Transport / Decoder Worker。
 * - 多个 Player 实例共享底层 Transport / Decoder Worker，并按 playerId 路由。
 */

import { PlaybackEngine } from './PlaybackEngine';
import type { SourceOptions } from '../shared/protocol';
import { resolvePlaybackPlan, supportsMsePlayback } from './PlaybackPlan';
import { supportsWebCodecs } from '../decoder/DecoderProbe';
import {
  resolveContainer,
  resolveDecoderBackend,
  type PlayerOptions,
  type ResolvedPlayerCoreOptions,
} from './PlayerOptions';
import type {
  PlayerEventsMap,
  PlayerEventName,
  PlayerEventListener,
  PlayerErrorPayload,
  PlayerScreenshotResult,
  PlayerRecordHandle,
  PlayerRecordResult,
  PlayerTimeUpdatePayload,
} from './PlayerEvents';
import {
  createPlayerInternals,
  startHeartbeat,
  markFrame,
  recordFinalize,
  recordReset,
  type PlayerInternalsState,
} from './PlayerInternals';
import { PlayerContainer } from '../ui/PlayerContainer';
import { PlayerScreenshot } from '../ui/PlayerScreenshot';
import { PlayerRecorder } from '../ui/PlayerRecorder';
import { jitterMs } from '../shared/jitter';
import { ErrorCode, classifyError } from '../shared/error-code';
import { snapshotPlayerStats, type PlayerStats, type PlayerStatus } from '../shared/stats';
import type { PipelineError } from '../shared/error-code';
import { PlaybackClock } from '../shared/playback-time';
import { DEFAULT_RECONNECT_DELAY_MS, DEFAULT_VIDEO_BUFFER_SECONDS } from '../shared/defaults';

type AnyListener = (data?: unknown) => void;

let playerInstanceCounter = 0;

export class Player {
  readonly playerId: string;
  readonly container: PlayerContainer;
  private engine: PlaybackEngine;
  private readonly listeners = new Map<PlayerEventName, Set<AnyListener>>();
  private readonly state: PlayerInternalsState;
  private readonly options: ResolvedPlayerCoreOptions;

  private fullscreenUnsub: (() => void) | null = null;
  private stopHeartbeat: (() => void) | null = null;

  private destroyed = false;
  private playbackClock = new PlaybackClock();
  private rawFlvPtsMs: number | null = null;

  constructor(opts: PlayerOptions) {
    if (!opts || !opts.container) {
      throw new Error('Player: container is required');
    }
    const zIndex = opts.zIndex ?? 100;
    const root = resolveContainer(opts.container, zIndex);
    const container = new PlayerContainer({
      root,
    });
    const decoderBackend = resolveDecoderBackend(opts);
    const containerHost = root;

    const playerId = `hq-player-${(++playerInstanceCounter).toString(36)}-${jitterMs(containerHost.id || containerHost.dataset['hqPlayerRoot'] || 'root', 0xfff).toString(36)}`;
    const volume = opts.volume ?? 1;
    const muted = opts.muted !== false;
    const startInternals = createPlayerInternals(playerId, {
      heartbeat: opts.heartbeat ?? 2000,
      timeout: opts.timeout ?? 5000,
      muted,
      volume,
      rotate: opts.rotate ?? 0,
      scale: opts.scale ?? 1,
    });

    this.playerId = playerId;
    this.container = container;
    this.state = startInternals;

    this.container.setRotate(opts.rotate ?? 0);
    this.container.setScale(opts.scale ?? 1);

    const initialSource = normalizeSource(typeof opts.source === 'string'
      ? detectSource(opts.source)
      : opts.source ?? {
        protocol: decoderBackend === 'webrtc' ? 'webrtc' : 'ws-flv',
        url: '',
      });
    const initialPlan = resolvePlaybackPlan({
      source: initialSource,
      backend: decoderBackend,
      decoderMode: opts.decoderMode ?? 'auto',
      useVideoRender: Boolean(opts.wcsUseVideoRender),
      supportsMse: supportsMsePlayback(),
      supportsWebCodecs: supportsWebCodecs(),
    });

    // 目标元素由播放计划决定，和 RendererPipelineFactory 共用相同规则。
    const useVideoRender = Boolean(opts.wcsUseVideoRender);
    let videoEl: HTMLVideoElement | null = null;
    let canvasEl: HTMLCanvasElement | null = null;
    if (initialPlan.targetKind === 'video') {
      videoEl = document.createElement('video');
      videoEl.muted = muted;
      videoEl.playsInline = true;
      videoEl.autoplay = false;
      videoEl.disablePictureInPicture = true;
      this.container.setVideoElement(videoEl);
    } else {
      canvasEl = document.createElement('canvas');
      canvasEl.width = 1;
      canvasEl.height = 1;
      this.container.setCanvasElement(canvasEl);
    }

    this.options = {
      width: opts.width ?? root.clientWidth ?? 640,
      height: opts.height ?? root.clientHeight ?? 360,
      fitMode: opts.fitMode ?? 'contain',
      decoderBackend,
      decoderMode: opts.decoderMode ?? 'auto',
      useVideoRender,
      isLive: opts.isLive ?? true,
      videoBuffer: opts.videoBuffer ?? DEFAULT_VIDEO_BUFFER_SECONDS,
      liveBufferLatencyChasing: opts.liveBufferLatencyChasing ?? false,
      mse: { ...(opts.mse ?? {}) },
      audioMode: opts.audioMode ?? 'auto',
      debug: Boolean(opts.debug),
      decoder: opts.decoder,
      source: initialSource,
    };

    const source: SourceOptions = initialSource;
    this.state.source = source;

    const engineOpts = {
      playerId,
      source,
      video: videoEl ?? undefined,
      canvas: canvasEl ?? undefined,
      size: { w: this.options.width, h: this.options.height },
      decoderBackend: decoderBackend === 'auto' ? undefined : decoderBackend,
      decoderMode: this.options.decoderMode,
      useVideoRender,
      fitMode: this.options.fitMode,
      decoderAssets: opts.decoder,
      videoBuffer: this.options.videoBuffer,
      isLive: this.options.isLive,
      liveBufferLatencyChasing: this.options.liveBufferLatencyChasing,
      mse: this.options.mse,
      muted,
      volume,
      audioMode: this.options.audioMode,
    };
    this.engine = new PlaybackEngine(engineOpts);

    this.mountListeners();
    this.installFullscreenListener();

    // 启动心跳(由 PlayerInternals 把超时事件抛给 this)
    this.stopHeartbeat = startHeartbeat(this.state, {
      onTick: () => undefined,
      onTimeout: (code, message) => this.handleTimeout(code, message),
      onStatsChange: (status) => this.handleStatus(status as PlayerStatus),
    });

    if (opts.autoplay) {
      // 异步启动,避免阻塞构造
      queueMicrotask(() => {
        if (!this.destroyed && !this.playStarted) {
          // 若 source 已是 SourceOptions 对象,直接传给 play(),避免 URL 字符串被 detectSource()
          // 按前缀误判(例如 ZLM 的 http://.../index/api/webrtc 被错判成 http-flv)。
          try {
            this.play(
              typeof opts.source === 'string'
                ? opts.source
                : (opts.source ?? { protocol: 'ws-flv', url: '' })
            );
          } catch { /* 忽略 */ }
        }
      });
    }
  }

  private playStarted = false;

  // ----------------------------------------------------------------------
  // 公开 API
  // ----------------------------------------------------------------------

  /**
   * 启动播放。url 可以是字符串或 SourceOptions。
   * - 字符串:按 url 协议特征自动推断 ws-flv / http-flv / webrtc;
   * - SourceOptions:完整形态,允许 signaling / fallback 等。
   */
  play(url: string | SourceOptions): void {
    if (this.destroyed) throw new Error('Player: destroyed');
    let source: SourceOptions;
    if (typeof url === 'string') {
      source = detectSource(url);
    } else {
      source = url;
    }
    source = normalizeSource(source);
    try {
      resolvePlaybackPlan({
        source,
        backend: this.options.decoderBackend,
        decoderMode: this.options.decoderMode,
        useVideoRender: this.options.useVideoRender,
        supportsMse: supportsMsePlayback(),
        supportsWebCodecs: supportsWebCodecs(),
      });
    } catch (err) {
      this.emitError(ErrorCode.PROTOCOL_UNSUPPORTED, err instanceof Error ? err.message : String(err));
      return;
    }
    this.state.source = source;
    this.playbackClock = new PlaybackClock(source.playback);
    this.rawFlvPtsMs = null;
    this.playStarted = true;
    try {
      if (this.engine.getSource().protocol !== source.protocol) {
        this.rebuildEngineForProtocol(source);
      } else {
        this.engine.replaceSource(source);
      }
      this.engine.start();
    } catch (err) {
      // 当前 source 与后端不兼容时（例如把 ws-flv URL 传给 wasm 后端），
      // 内部 Record 仍可能被 PlaybackEngine 接受，这里直接暴露错误。
      const code = ErrorCode.PROTOCOL_UNSUPPORTED;
      this.emitError(code, err instanceof Error ? err.message : String(err));
    }
    this.emit('play', undefined);
  }

  pause(): void {
    if (this.destroyed) return;
    this.engine.pause();
    this.emit('pause', undefined);
  }

  resume(): void {
    if (this.destroyed) return;
    this.engine.resume();
  }

  /** 销毁 Player 并释放所有资源。调用后对象不可再用。 */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.fullscreenUnsub) this.fullscreenUnsub();
    if (this.stopHeartbeat) this.stopHeartbeat();
    try {
      this.engine.destroy();
    } catch (err) {
      if (this.options.debug) console.error('[Player] engine.destroy threw', err);
    }
    this.container.dispose();
    this.emit('destroy', undefined);
    this.listeners.clear();
  }

  isDestroyed(): boolean { return this.destroyed; }

  // ---- 视频控制 ----

  /** 进入全屏。 */
  async fullscreen(): Promise<void> {
    await this.container.requestFullscreen();
  }

  /** 退出全屏。 */
  async quitFullscreen(): Promise<void> {
    await this.container.quitFullscreen();
  }

  isFullscreen(): boolean {
    return this.container.isFullscreen();
  }

  // ---- 截图 ----
  async screenshot(name?: string): Promise<PlayerScreenshotResult | null> {
    const target = this.container.getVideoElement() ?? this.container.getCanvasElement();
    if (!target) return null;
    const result = await PlayerScreenshot.capture(target);
    if (result) {
      const filename = PlayerScreenshot.suggestFilename(name, 'png');
      PlayerScreenshot.download(result, filename);
      this.emit('screenshot', result);
    }
    return result;
  }

  // ---- 录像 ----

  /**
   * 开始录像。返回内部状态句柄(也可通过 player.on('recordStart') 监听)。
   * - name:仅影响建议文件名。
   * - 失败时(MediaRecorder 不支持 / captureStream 受限)返回 null。
   */
  startRecord(name?: string): PlayerRecordHandle | null {
    if (this.state.record.active) return this.handleRecordHandle();
    const target = this.container.getVideoElement() ?? this.container.getCanvasElement();
    if (!target) return null;
    try {
      const recorder = PlayerRecorder.start(target, this.state.record);
      if (!recorder) {
        this.emitError(
          ErrorCode.RECORDING_UNSUPPORTED,
          'MediaRecorder is unavailable or rejected all supported MIME types',
        );
        recordReset(this.state);
        return null;
      }
    } catch (err) {
      this.emitError(
        ErrorCode.RECORDING_START_FAILED,
        `record start failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      recordReset(this.state);
      return null;
    }
    this.state.record.active = true;
    this.state.record.suggestedFilename = PlayerRecorder.suggestFilename(name, 'webm');
    const handle = this.handleRecordHandle();
    this.emit('recordStart', handle);
    return handle;
  }

  stopRecord(): Promise<PlayerRecordResult | null> {
    return new Promise((resolve) => {
      if (!this.state.record.active) {
        resolve(null);
        return;
      }
      // recorder.stop 是异步,但 chunks 在 dataavailable 事件中已累积;这里直接同步打包。
      PlayerRecorder.stop(this.state.record);
      const filename = this.state.record.suggestedFilename;
      const bytesRecorded = this.state.record.bytesRecorded;
      const finalized = recordFinalize(this.state);
      if (!finalized) { resolve(null); return; }
      recordReset(this.state);
      const result: PlayerRecordResult = {
        blob: finalized.blob,
        url: finalized.url,
        durationMs: finalized.durationMs,
        active: false,
        suggestedFilename: filename,
        bytesRecorded,
      };
      PlayerRecorder.download({ blob: result.blob, url: result.url }, filename);
      this.emit('recordStop', result);
      resolve(result);
    });
  }

  // ---- 音量 ----

  setVolume(volume: number): void {
    const v = Math.max(0, Math.min(1, volume));
    this.state.volume = v;
    this.engine.setVolume(v);
    this.emitVolume();
  }

  getVolume(): number { return this.state.volume; }
  isMuted(): boolean { return this.state.muted; }

  mute(): void {
    this.state.muted = true;
    this.engine.setMuted(true);
    this.emitVolume();
  }

  unmute(): void {
    this.state.muted = false;
    this.engine.setMuted(false);
    this.emitVolume();
  }

  toggleMute(): void {
    if (this.state.muted) this.unmute(); else this.mute();
  }

  // ---- 旋转 / 缩放 ----

  setRotate(deg: number): void {
    const d = ((deg % 360) + 360) % 360;
    this.state.rotate = d;
    this.container.setRotate(d);
    this.emit('rotate', { rotate: d });
  }

  getRotate(): number { return this.state.rotate; }

  setScale(scale: number): void {
    const s = Math.max(0.1, Math.min(4, scale));
    this.state.scale = s;
    this.container.setScale(s);
    this.emit('scale', { scale: s });
  }

  getScale(): number { return this.state.scale; }

  // ---- 事件订阅 ----
  on<E extends PlayerEventName>(event: E, listener: PlayerEventListener<E>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as AnyListener);
    return () => this.listeners.get(event)?.delete(listener as AnyListener);
  }

  off<E extends PlayerEventName>(event: E, listener: PlayerEventListener<E>): void {
    this.listeners.get(event)?.delete(listener as AnyListener);
  }

  // ---- 状态查询 ----

  getStats(): PlayerStats { return snapshotPlayerStats(this.state.lastStats); }

  /**
   * Returns the relative playback position in seconds. The first rendered
   * video PTS is treated as zero, matching Jessibuca's timeUpdate semantics.
   */
  getCurrentTime(): number {
    return this.getPlaybackTime().currentTime ?? 0;
  }

  /** Returns the current PTS, relative position, and optional recording time. */
  getPlaybackTime(): PlayerTimeUpdatePayload {
    return this.playbackClock.snapshot(this.state.lastStats.status, this.rawFlvPtsMs);
  }

  // ----------------------------------------------------------------------
  // 内部
  // ----------------------------------------------------------------------
  private mountListeners(): void {
    this.engine.on('rawFlvPts', (pts) => {
      this.rawFlvPtsMs = pts;
      this.emit('rawFlvPts', { rawFlvPtsMs: pts });
    });
    this.engine.on('streamEnd', (event) => this.emit('streamEnd', event));
    // engine.on("status") 把生命周期作为 state 事件对外分发,与 jessibuca 'state' 一致。
    this.engine.on('status', (status: PlayerStatus) => {
      this.handleStatus(status);
    });
    // engine.on("stats") 镜像 stats(加入 currentSource)
    this.engine.on('stats', (stats) => {
      this.state.lastStats = snapshotPlayerStats(stats);
      this.emit('stats', this.toPlayerStats(stats));
    });
    // 将 engine.on("error") 转发为 emit("error")。
    this.engine.on('error', (err) => {
      const severity = err.severity ?? classifyError(err.code);
      this.state.lastError = { code: err.code, severity, message: err.message, detail: err.detail };
      this.emitError(err.code, err.message, undefined, err.detail);
    });
    // pipeline 帧事件
    this.engine.getPipeline().on('frame', ({ pts }) => {
      const recoveredFromTimeout = markFrame(this.state);
      if (recoveredFromTimeout) {
        if (this.state.lastError?.code === ErrorCode.WEBRTC_TRACK_TIMEOUT) {
          this.state.lastError = null;
        }
        if (this.state.lastStats.status !== 'playing') {
          this.handleStatus('playing');
        }
      }
      this.playbackClock.update(pts);
      this.emit('timeUpdate', this.getPlaybackTime());
    });
  }

  private toPlayerStats(stats: PlayerStats): import('./PlayerEvents').PlayerStatsPayload {
    return {
      ...snapshotPlayerStats(stats),
      currentSource: this.state.source ? { ...this.state.source } : null,
    };
  }

  private handleStatus(status: PlayerStatus): void {
    this.state.lastStats.status = status;
    this.emit('state', status);
  }

  private handleRecordHandle(): PlayerRecordHandle {
    return {
      active: this.state.record.active,
      suggestedFilename: this.state.record.suggestedFilename,
      bytesRecorded: this.state.record.bytesRecorded,
    };
  }

  private handleTimeout(code: ErrorCode, message: string): void {
    this.state.lastError = { code, severity: classifyError(code), message };
    this.emitError(code, message);
    this.emit('timeout', { code, message });
  }

  private emitError(
    code: ErrorCode,
    message: string,
    cause?: PipelineError | Error,
    detail?: unknown,
  ): void {
    const payload: PlayerErrorPayload = { code, message, cause, detail };
    this.emit('error', payload);
  }

  /**
   * 不同协议可能要求不同的渲染目标（例如 WebRTC 和 MSE 使用 video）。
   * 因此跨协议换源时重建引擎和管线；同协议换 URL 则由 PlaybackEngine 原地重启。
   */
  private rebuildEngineForProtocol(source: SourceOptions): void {
    this.engine.destroy();

    const plan = resolvePlaybackPlan({
      source,
      backend: this.options.decoderBackend,
      decoderMode: this.options.decoderMode,
      useVideoRender: this.options.useVideoRender,
      supportsMse: supportsMsePlayback(),
      supportsWebCodecs: supportsWebCodecs(),
    });
    const useVideo = plan.targetKind === 'video';
    let video = this.container.getVideoElement();
    let canvas = this.container.getCanvasElement();
    if (useVideo && !video) {
      canvas = null;
      this.container.setCanvasElement(null);
      video = document.createElement('video');
      video.muted = this.state.muted;
      video.volume = this.state.volume;
      video.playsInline = true;
      video.autoplay = false;
      video.disablePictureInPicture = true;
      this.container.setVideoElement(video);
    } else if (!useVideo && !canvas) {
      video = null;
      this.container.setVideoElement(null);
      canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      this.container.setCanvasElement(canvas);
    }

    this.engine = new PlaybackEngine({
      playerId: this.playerId,
      source,
      video: video ?? undefined,
      canvas: canvas ?? undefined,
      size: { w: this.options.width, h: this.options.height },
      decoderBackend: this.options.decoderBackend === 'auto' ? undefined : this.options.decoderBackend,
      decoderMode: this.options.decoderMode,
      useVideoRender: this.options.useVideoRender,
      fitMode: this.options.fitMode,
      decoderAssets: this.options.decoder,
      videoBuffer: this.options.videoBuffer,
      isLive: this.options.isLive,
      liveBufferLatencyChasing: this.options.liveBufferLatencyChasing,
      mse: this.options.mse,
      muted: this.state.muted,
      volume: this.state.volume,
      audioMode: this.options.audioMode ?? 'auto',
    });
    this.mountListeners();
  }

  private emitVolume(): void {
    this.emit('volume', { volume: this.state.volume, muted: this.state.muted });
  }


  private installFullscreenListener(): void {
    this.fullscreenUnsub = this.container.onFullscreenChange(() => {
      const flag = this.container.isFullscreen();
      this.container.setFullscreen(flag);
      this.emit('fullscreen', { fullscreen: flag });
    });
  }

  private emit<E extends PlayerEventName>(event: E, payload: PlayerEventsMap[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const l of set) {
      try {
        (l as PlayerEventListener<E>)(payload);
      } catch (err) {
        if (this.options.debug) console.error(`[Player] listener for ${String(event)} threw`, err);
      }
    }
  }
}
// ----------------------------------------------------------------------
// 工具函数
// ----------------------------------------------------------------------

function detectSource(url: string): SourceOptions {
  const lower = url.toLowerCase();
  if (lower.startsWith('ws://') || lower.startsWith('wss://')) {
    return { protocol: 'ws-flv', url };
  }
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    // SourceProtocol 暂不区分 http/https + flv;统一用 'http-flv'。
    return { protocol: 'http-flv', url };
  }
  // webrtc:// 也支持
  if (lower.startsWith('webrtc://')) return { protocol: 'webrtc', url };
  return { protocol: 'ws-flv', url };
}

function normalizeSource(source: SourceOptions): SourceOptions {
  const normalized: SourceOptions = {
    ...source,
    autoReconnect: source.autoReconnect ?? true,
    maxReconnectAttempts: source.maxReconnectAttempts ?? 5,
    reconnectDelayMs: source.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS,
    receiveAudio: source.receiveAudio ?? false,
    playback: source.playback ? { ...source.playback } : undefined,
    iceServers: source.iceServers?.map((server) => ({ ...server })),
    headers: source.headers ? { ...source.headers } : undefined,
  };
  if (source.fallback) normalized.fallback = normalizeSource(source.fallback);
  return normalized;
}
