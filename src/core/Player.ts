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
  suspendHeartbeat,
  recordFinalize,
  recordReset,
  type PlayerInternalsState,
} from './PlayerInternals';
import { PlayerContainer } from '../ui/PlayerContainer';
import { PlayerScreenshot } from '../ui/PlayerScreenshot';
import { PlayerRecorder } from '../ui/PlayerRecorder';
import { jitterMs } from '../shared/jitter';
import { ErrorCode, classifyError } from '../shared/error-code';
import { snapshotPlayerStats, type DecoderBackendTag, type PlayerStats, type PlayerStatus } from '../shared/stats';
import type { PipelineError } from '../shared/error-code';
import { PlaybackClock } from '../shared/playback-time';
import { DEFAULT_RECONNECT_DELAY_MS, DEFAULT_VIDEO_BUFFER_SECONDS } from '../shared/defaults';
import { BackendTracker } from './BackendTracker';
import { PlayerCandidate, type PlayerCandidateCommitOptions, type PlayerCandidateOptions } from './PlayerCandidate';
import type { WebRtcReleaseReason } from '../renderer/WebRtcSignalingAdapter';
import type { WebRtcControl } from '../renderer/WebRtcControlChannel';

type AnyListener = (data?: unknown) => void;

let playerInstanceCounter = 0;

export class Player {
  readonly playerId: string;
  readonly container: PlayerContainer;
  private engine: PlaybackEngine;
  private recordStopping: Promise<PlayerRecordResult | null> | null = null;
  private readonly listeners = new Map<PlayerEventName, Set<AnyListener>>();
  private readonly state: PlayerInternalsState;
  private readonly options: ResolvedPlayerCoreOptions;

  private fullscreenUnsub: (() => void) | null = null;
  private stopHeartbeat: (() => void) | null = null;
  private readonly backendTracker = new BackendTracker();
  /** 主路最近一次确认的后端；候选取消后恢复回主路时使用。 */
  private primaryBackend: DecoderBackendTag | null = null;
  private mediaPaused = false;

  private destroyed = false;
  private playbackClock = new PlaybackClock();
  private rawFlvPtsMs: number | null = null;
  private candidate: PlayerCandidate | null = null;
  private candidateStateUnsubscribe: (() => void) | null = null;
  private candidateFrameUnsubscribe: (() => void) | null = null;
  private candidateStatsUnsubscribe: (() => void) | null = null;
  private activeSurface: 'primary' | 'candidate' = 'primary';
  private candidateCounter = 0;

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
    this.startHeartbeatTimer();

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
    if (this.candidate) this.cancelCandidate(this.candidate.id);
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
    this.state.lastStats.webRtcAudio = undefined;
    this.state.lastStats.media = undefined;
    this.rawFlvPtsMs = null;
    this.playStarted = true;
    // 新一次 play 代表恢复播放：清掉 pauseMedia() 的本地暂停态并重启心跳。
    this.mediaPaused = false;
    this.resumeHeartbeatTimer();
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
    if (this.activeSurface === 'candidate') {
      // 候选已接管时只暂停当前 video，保留 PeerConnection，恢复后不必重新协商。
      this.candidate?.pause();
      this.handleStatus('paused');
    } else {
      // 预热阶段暂停主路时取消候选，防止用户暂停期间仍创建设备 P2P 会话。
      if (this.candidate) this.cancelCandidate(this.candidate.id);
      this.engine.pause();
    }
    this.emit('pause', undefined);
  }

  resume(): void {
    if (this.destroyed) return;
    if (this.activeSurface === 'candidate') {
      // 浏览器可能拒绝非用户手势触发的 play；候选对象会把该失败转成结构化状态事件。
      void this.candidate?.resume();
      this.handleStatus('playing');
    } else {
      this.engine.resume();
    }
  }

  /**
   * 本地暂停当前播放面，不销毁 PeerConnection/DataChannel，也不停止设备流。
   *
   * 用于 P2P 播放收到设备 pause 确认后暂停本地渲染；同时暂停心跳，
   * 避免设备暂停发帧超过 heartbeat 阈值被误判为断流。
   * MSE 的暂停仍应使用 pause()，它需要通知媒体服务器暂停推流。
   */
  pauseMedia(): void {
    if (this.destroyed || this.mediaPaused) return;
    this.mediaPaused = true;
    this.suspendHeartbeatTimer();
    if (this.activeSurface === 'candidate' && this.candidate) {
      this.candidate.pause();
      return;
    }
    try {
      this.container.getVideoElement()?.pause();
    } catch {
      // video 可能已被换源或销毁；心跳已暂停，调用方仍可继续清理。
    }
  }

  /** 恢复 pauseMedia() 暂停的本地播放面，并重启心跳。 */
  async resumeMedia(): Promise<void> {
    if (this.destroyed || !this.mediaPaused) return;
    if (this.activeSurface === 'candidate' && this.candidate) {
      await this.candidate.resume();
    } else {
      const video = this.container.getVideoElement();
      if (video) await video.play();
    }
    if (this.destroyed) return;
    this.mediaPaused = false;
    this.resumeHeartbeatTimer();
  }

  /** 当前实际生效的渲染后端；候选激活时为 webrtc，否则为主路后端。 */
  getActiveBackend(): DecoderBackendTag | null {
    return this.backendTracker.backend;
  }

  /**
   * 在当前 MSE 主路上预热一条不可见的 WebRTC 候选路。
   * 此方法只负责创建 PeerConnection 并等待连续视频帧，不会切换画面；
   * 管理端可据此统一控制多分屏的并发协商和切换时机。
   */
  async prepareCandidate(options: PlayerCandidateOptions): Promise<string> {
    if (this.destroyed) throw new Error('Player: destroyed');
    if (!this.playStarted || this.engine.getPipeline().backend !== 'mse' || !this.engine.video) {
      throw new Error('Player: candidates require an active video-based MSE primary');
    }
    if (this.state.lastStats.status !== 'playing') throw new Error('Player: MSE primary must be playing');
    if (this.candidate) this.cancelCandidate(this.candidate.id);

    const candidateId = `${this.playerId}-candidate-${(++this.candidateCounter).toString(36)}`;
    const candidate = new PlayerCandidate(candidateId, options, {
      playerId: this.playerId,
      container: this.container,
      fitMode: this.options.fitMode,
      volume: this.state.volume,
    });
    this.candidate = candidate;
    // 候选状态与主路状态分开处理，预热失败时绝不能把正常播放的 MSE 标记为失败。
    this.candidateStateUnsubscribe = candidate.on('state', ({ status, error }) => {
      if (this.candidate === candidate && status === 'error') {
        this.failCandidate(candidate, error?.code ?? ErrorCode.WEBRTC_NEGOTIATION_FAILED,
          error?.message ?? 'WebRTC candidate failed');
      }
    });
    // 只有候选成为当前画面后，它的帧才更新播放器公开的时间轴和心跳。
    this.candidateFrameUnsubscribe = candidate.on('frame', ({ pts }) => {
      if (this.candidate !== candidate || this.activeSurface !== 'candidate') return;
      markFrame(this.state);
      this.playbackClock.update(pts);
      this.emit('timeUpdate', this.getPlaybackTime());
    });
    // 回放自然结束由管理端按会话语义处理，播放器不擅自重播旧 RTSP 主路。
    candidate.on('streamEnd', (event) => {
      if (this.candidate === candidate) this.emit('streamEnd', event);
    });
    candidate.on('controlChange', (event) => {
      if (this.candidate === candidate && this.activeSurface === 'candidate') {
        this.emit('webrtcControlChange', event);
      }
    });
    // 候选激活期间公开 WebRTC 解码统计，避免继续展示已暂停的 MSE 统计。
    this.candidateStatsUnsubscribe = candidate.on('stats', (stats) => {
      if (this.candidate !== candidate || this.activeSurface !== 'candidate') return;
      this.state.lastStats = {
        ...this.state.lastStats,
        transport: undefined,
        webRtcAudio: stats.webRtcAudio,
        media: stats.media,
        decoder: { backend: 'webrtc', hwAccelerated: false, fps: stats.fps, dropped: stats.dropped },
      };
      this.emit('stats', { ...snapshotPlayerStats(this.state.lastStats), currentSource: candidate.source });
    });

    // 先通知管理端进入连接态，再启动底层管线；应用可据此展示状态或更新队列占用数。
    this.emit('candidateState', { candidateId, state: 'connecting' });
    try {
      candidate.start();
      await candidate.waitUntilReady();
      if (this.candidate !== candidate || this.destroyed) throw new Error('WebRTC candidate was cancelled');
      this.emit('candidateState', { candidateId, state: 'ready' });
      return candidateId;
    } catch (error) {
      if (this.candidate === candidate) {
        const failure = candidate.failure ?? {
          code: ErrorCode.WEBRTC_FIRST_FRAME_TIMEOUT,
          message: errorMessage(error),
        };
        this.emit('candidateState', { candidateId, state: 'failed', error: failure });
        this.cancelCandidateInternal('failed');
      }
      throw error;
    }
  }

  /** 返回当前播放面的通用 WebRTC 控制句柄，由管理平台自行封装业务命令。 */
  getWebRtcControl(): WebRtcControl | null {
    if (this.destroyed) return null;
    if (this.activeSurface === 'candidate') return this.candidate?.getControl() ?? null;
    return this.engine.getWebRtcControl();
  }

  /**
   * 在候选仍有新帧且 MSE 主路仍播放时切换画面。
   * 两个 video 会短暂重叠；隐藏主路后再按配置释放或保留本地 MSE 连接。
   */
  commitCandidate(candidateId: string, options: PlayerCandidateCommitOptions = {}): void {
    const candidate = this.candidate;
    if (!candidate || candidate.id !== candidateId) throw new Error('Player: candidate is not current');
    if (this.state.lastStats.status !== 'playing') throw new Error('Player: MSE primary stopped before commit');
    if (this.state.record.active) throw new Error('Player: stop recording before switching surfaces');
    if (!candidate.canCommit()) throw new Error('Player: candidate frames are no longer fresh');
    if (this.activeSurface === 'candidate') return;

    // 只有 canCommit 已确认画面有效后才交换可见层；候选建连期间主画面始终保持可见。
    this.activeSurface = 'candidate';
    this.container.setActiveVideoElement(candidate.video);
    this.state.source = candidate.source;
    this.playbackClock = new PlaybackClock(candidate.source.playback);
    this.engine.setMuted(true);
    candidate.setAudioState(this.state.muted, this.state.volume);
    // 默认停止浏览器侧 MSE 下载和解码，但保留 engine 中的地址供回退时重新起播；
    // 保留连接模式会软暂停主视频，不代表两路持续同步播放或回退时已有最新帧。
    if (options.keepPrimaryPlaying) this.engine.pause();
    else this.engine.suspend();
    this.emit('candidateState', { candidateId, state: 'active' });
    this.emit('webrtcControlChange', { control: candidate.getControl() });
    const backendEvent = this.backendTracker.select('webrtc', 'candidate-commit');
    if (backendEvent) this.emit('backendChange', backendEvent);
    this.handleStatus('playing');
    this.emit('handover', { active: 'candidate', candidateId });
  }

  /**
   * 取消尚未提交的候选，或在候选已经接管画面时恢复到 MSE 主路。
   * 可传 candidateId 防止过期的异步队列任务误取消更新后的候选。
   */
  cancelCandidate(candidateId?: string): void {
    if (!this.candidate || (candidateId && this.candidate.id !== candidateId)) return;
    const previousId = this.candidate.id;
    if (this.activeSurface === 'candidate') this.restorePrimary(previousId);
    this.cancelCandidateInternal('cancelled');
    this.emit('candidateState', { candidateId: previousId, state: 'cancelled' });
  }

  /** 销毁 Player 并释放所有资源。调用后对象不可再用。 */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.fullscreenUnsub) this.fullscreenUnsub();
    if (this.stopHeartbeat) this.stopHeartbeat();
    this.cancelCandidateInternal('stopped');
    if (this.state.record.active) {
      void PlayerRecorder.stop(this.state.record);
      recordReset(this.state);
    }
    this.emit('webrtcControlChange', { control: null });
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
    if (target instanceof HTMLCanvasElement) this.engine.getPipeline().redrawForCapture?.();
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
    const ext = this.state.record.mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
    this.state.record.suggestedFilename = PlayerRecorder.suggestFilename(name, ext);
    const handle = this.handleRecordHandle();
    this.emit('recordStart', handle);
    return handle;
  }

  stopRecord(): Promise<PlayerRecordResult | null> {
    if (this.recordStopping) return this.recordStopping;
    const { record } = this.state;
    if (!record.active || !record.recorder) return Promise.resolve(null);
    this.recordStopping = PlayerRecorder.stop(record).then(() => {
      if (this.destroyed || record !== this.state.record) return null;
      const finalized = recordFinalize(this.state);
      recordReset(this.state);
      if (!finalized) return null;
      if (!finalized.blob.size) {
        URL.revokeObjectURL(finalized.url);
        return null;
      }
      const result: PlayerRecordResult = {
        ...finalized, active: false, suggestedFilename: record.suggestedFilename,
        bytesRecorded: finalized.blob.size,
      };
      PlayerRecorder.download(result, result.suggestedFilename);
      this.emit('recordStop', result);
      return result;
    }).finally(() => {
      this.recordStopping = null;
    });
    return this.recordStopping;
  }

  // ---- 音量 ----

  setVolume(volume: number): void {
    const v = Math.max(0, Math.min(1, volume));
    this.state.volume = v;
    this.engine.setVolume(v);
    this.candidate?.setAudioState(this.activeSurface !== 'candidate' || this.state.muted, v);
    this.emitVolume();
  }

  getVolume(): number { return this.state.volume; }
  isMuted(): boolean { return this.state.muted; }

  mute(): void {
    this.state.muted = true;
    this.engine.setMuted(true);
    this.candidate?.setAudioState(true, this.state.volume);
    this.emitVolume();
  }

  unmute(): void {
    this.state.muted = false;
    this.engine.setMuted(this.activeSurface === 'candidate');
    this.candidate?.setAudioState(this.activeSurface !== 'candidate', this.state.volume);
    this.emitVolume();
  }

  toggleMute(): void {
    if (this.state.muted) this.unmute(); else this.mute();
  }

  setFitMode(mode: ResolvedPlayerCoreOptions['fitMode']): void {
    if (this.destroyed) return;
    this.options.fitMode = mode;
    this.engine.getPipeline().setFitMode(mode);
    this.candidate?.setFitMode(mode);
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

  getStats(): PlayerStats {
    const stats = snapshotPlayerStats(this.state.lastStats);
    if (this.activeSurface !== 'candidate' || !this.candidate) return stats;
    const candidateStats = this.candidate.getStats();
    stats.transport = undefined;
    stats.webRtcAudio = candidateStats.webRtcAudio;
    stats.media = candidateStats.media;
    stats.decoder = {
      backend: 'webrtc',
      hwAccelerated: false,
      fps: candidateStats.fps,
      dropped: candidateStats.dropped,
    };
    return stats;
  }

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
    this.engine.on('configured', ({ backend }) => this.handleEngineConfigured(backend));
    this.engine.on('controlChange', (event) => {
      if (!this.destroyed && this.activeSurface === 'primary') this.emit('webrtcControlChange', event);
    });
    this.engine.on('rawFlvPts', (pts) => {
      this.rawFlvPtsMs = pts;
      this.emit('rawFlvPts', { rawFlvPtsMs: pts });
    });
    this.engine.on('streamEnd', (event) => this.emit('streamEnd', event));
    // engine.on("status") 把生命周期作为 state 事件对外分发,与 jessibuca 'state' 一致。
    this.engine.on('status', (status: PlayerStatus) => {
      if (this.activeSurface !== 'primary') return;
      this.handleStatus(status);
    });
    // engine.on("stats") 镜像 stats(加入 currentSource)
    this.engine.on('stats', (stats) => {
      if (this.activeSurface !== 'primary') return;
      this.state.lastStats = snapshotPlayerStats(stats);
      this.emit('stats', this.toPlayerStats(stats));
    });
    // 将 engine.on("error") 转发为 emit("error")。
    this.engine.on('error', (err) => {
      if (this.activeSurface !== 'primary') return;
      const severity = err.severity ?? classifyError(err.code);
      this.state.lastError = { code: err.code, severity, message: err.message, detail: err.detail };
      this.emitError(err.code, err.message, undefined, err.detail);
    });
    // pipeline 帧事件
    this.engine.getPipeline().on('frame', ({ pts }) => {
      if (this.activeSurface !== 'primary') return;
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

  private startHeartbeatTimer(): void {
    if (this.stopHeartbeat || !this.state.heartbeat.enabled) return;
    this.stopHeartbeat = startHeartbeat(this.state, {
      onTick: () => undefined,
      onTimeout: (code, message) => this.handleTimeout(code, message),
      onStatsChange: (status) => this.handleStatus(status as PlayerStatus),
    });
  }

  private suspendHeartbeatTimer(): void {
    this.stopHeartbeat?.();
    this.stopHeartbeat = null;
    suspendHeartbeat(this.state);
  }

  private resumeHeartbeatTimer(): void {
    if (this.stopHeartbeat || !this.state.heartbeat.enabled) return;
    // 暂停期间没有帧事件；恢复时先刷新基线，避免立即触发一次超时。
    markFrame(this.state);
    this.startHeartbeatTimer();
  }

  /** 主路管线确认后端时更新主路记录；候选激活期间不能覆盖当前可见后端。 */
  private handleEngineConfigured(backend: DecoderBackendTag): void {
    this.primaryBackend = backend;
    if (this.activeSurface !== 'primary') return;
    const event = this.backendTracker.select(
      backend,
      this.backendTracker.backend ? 'source-switch' : 'initial',
    );
    if (event) this.emit('backendChange', event);
  }

  private failCandidate(candidate: PlayerCandidate, code: ErrorCode, message: string): void {
    if (this.candidate !== candidate) return;
    const candidateId = candidate.id;
    // 预热失败时主路本来就在播放；只有候选已接管的运行期故障才执行画面回切。
    if (this.activeSurface === 'candidate') this.restorePrimary(candidateId);
    this.emit('candidateState', { candidateId, state: 'failed', error: { code, message } });
    this.cancelCandidateInternal('failed');
  }

  private restorePrimary(candidateId: string): void {
    // 先恢复主 video 的可见性和音轨，再按主路原地址继续播放，避免隐藏候选销毁后露出空舞台。
    const wasPaused = this.state.lastStats.status === 'paused';
    this.activeSurface = 'primary';
    const primary = this.container.getPrimaryVideoElement();
    if (primary) this.container.setActiveVideoElement(primary);
    this.state.source = this.engine.getSource();
    this.state.lastStats.webRtcAudio = undefined;
    this.state.lastStats.media = undefined;
    this.playbackClock = new PlaybackClock(this.state.source.playback);
    this.candidate?.setAudioState(true, this.state.volume);
    this.engine.setMuted(this.state.muted);
    if (!wasPaused) this.engine.resume();
    this.handleStatus(wasPaused ? 'paused' : 'buffering');
    const backendEvent = this.backendTracker.select(this.primaryBackend ?? 'mse', 'candidate-cancel');
    if (backendEvent) this.emit('backendChange', backendEvent);
    this.emit('handover', { active: 'primary', candidateId });
    this.emit('webrtcControlChange', { control: this.engine.getWebRtcControl() });
  }

  private cancelCandidateInternal(reason: WebRtcReleaseReason): void {
    const candidate = this.candidate;
    if (!candidate) return;
    // 先清空当前引用并解绑回调，再销毁底层会话，避免同步清理事件重入当前候选状态机。
    this.candidate = null;
    this.candidateStateUnsubscribe?.();
    this.candidateStateUnsubscribe = null;
    this.candidateFrameUnsubscribe?.();
    this.candidateFrameUnsubscribe = null;
    this.candidateStatsUnsubscribe?.();
    this.candidateStatsUnsubscribe = null;
    candidate.dispose(reason);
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
  if (/\.mp4(?:$|[?#])/.test(lower)) return { protocol: 'mp4', url };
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
    dataChannelControl: source.dataChannelControl
      ? { ...source.dataChannelControl }
      : undefined,
    headers: source.headers ? { ...source.headers } : undefined,
  };
  if (source.fallback) normalized.fallback = normalizeSource(source.fallback);
  return normalized;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
