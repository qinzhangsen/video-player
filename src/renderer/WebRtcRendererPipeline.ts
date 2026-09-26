/**
 * ZLM WebRTC 渲染管线，支持显式 WS-FLV/MSE 兜底。
 *
 * 标准 WebRTC 保持浏览器原生路径：RTP、抖动缓冲和解码不会经过项目的
 * FLV 解复用器或 DecoderWorker。
 *
 * 状态机（权威状态）：
 *   idle → connecting → buffering → playing
 *                ↓               ↓
 *        reconnecting        reconnecting (ICE restart / fallback MSE)
 *                              ↓
 *                            playing | error | frozen
 *
 * 错误通过结构化的 `state` 事件（`error` 字段）和旧版 `error` 事件发出；
 * 调用方可以根据 `code` 分支处理（参见 `error-code.ts`）。
 */

import { MpegtsRendererPipeline } from './MpegtsRendererPipeline';
import { AudioEngine } from '../audio/AudioEngine';
import { isMseFlvProtocol, type DecoderAssetOptions, type SourceOptions } from '../shared/protocol';
import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '../shared/media';
import {
  type RenderPipeline,
  type RenderPipelineStats,
  type RenderTarget,
  type RenderStatus,
  RenderPipelineEmitter,
} from './types';
import { ErrorCode, classifyError, type PipelineError } from '../shared/error-code';
import { slotIdJitterMs } from '../shared/jitter';
import {
  DEFAULT_FIRST_FRAME_TIMEOUT_MS,
  DEFAULT_ICE_DISCONNECT_GRACE_MS,
  DEFAULT_ICE_GATHERING_TIMEOUT_MS,
  DEFAULT_RECONNECT_DELAY_MS,
  DEFAULT_SIGNALING_TIMEOUT_MS,
} from '../shared/defaults';
import { reconnectDelayMs, reconnectExhausted } from '../shared/reconnect-policy';

type ActivePipeline = 'webrtc' | 'mse' | null;

interface ZlmAnswer {
  code?: number;
  msg?: string;
  sdp?: string;
  type?: RTCSdpType;
}

export interface WebRtcRendererPipelineOptions {
  slotId?: string;
  audio?: AudioEngine;
  assets?: DecoderAssetOptions;
  videoBuffer?: number;
  isLive?: boolean;
}

export class WebRtcRendererPipeline extends RenderPipelineEmitter implements RenderPipeline {
  readonly backend = 'webrtc' as const;
  readonly ownsTransport = true;

  private readonly slotId: string;
  private readonly audio: AudioEngine;
  private readonly assets?: DecoderAssetOptions;
  private readonly videoBuffer?: number;
  private readonly isLive?: boolean;
  private video: HTMLVideoElement | null = null;
  private remoteStream: MediaStream | null = null;
  private target: RenderTarget | null = null;
  private pc: RTCPeerConnection | null = null;
  private mse: MpegtsRendererPipeline | null = null;
  private active: ActivePipeline = null;
  private source: SourceOptions | null = null;
  private fitMode: 'contain' | 'stretch' = 'contain';
  private disposed = false;
  private runId = 0;
  private trackTimer: number | null = null;
  private firstFrameTimer: number | null = null;
  private statsTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private iceRecoveryTimer: number | null = null;
  private reconnectAttempts = 0;
  private connectionGeneration = 0;
  private signalingController: AbortController | null = null;
  private iceRestartAttempts = 0;
  private iceRestartInProgress = false;
  private firstFrameSeen = false;
  private videoFrameCallbackId: number | null = null;
  private videoClockTimer: number | null = null;
  private lastVideoMediaTime = -1;
  /** 卡顿检测看门狗：超时仍未收到第一帧时标记为 `frozen`。 */
  private frozenWatchdogTimer: number | null = null;
  private removeVideoListeners: Array<() => void> = [];
  private stats: RenderPipelineStats = {
    backend: 'webrtc',
    fps: 0,
    dropped: 0,
  };
  private state: RenderStatus = 'idle';
  private lastError: PipelineError | undefined;

  constructor(opts: WebRtcRendererPipelineOptions = {}) {
    super();
    this.slotId = opts.slotId ?? 'webrtc-unknown';
    this.audio = opts.audio ?? new AudioEngine();
    this.assets = opts.assets;
    this.videoBuffer = opts.videoBuffer;
    this.isLive = opts.isLive;
  }

  attach(target: RenderTarget): void {
    if (this.disposed) throw new Error('WebRtcRendererPipeline: disposed');
    if (target.kind !== 'video') {
      throw new Error('WebRtcRendererPipeline only supports target.kind === "video"');
    }
    if (this.video) throw new Error('WebRtcRendererPipeline: already attached');
    this.target = target;
    this.video = target.video;
    this.video.autoplay = true;
    this.video.playsInline = true;
    this.video.controls = false;
    this.video.disablePictureInPicture = true;
    this.audio.attachNativeMedia(this.video);
    this.audio.setDefaultPath('native');
    this.applyObjectFit();
    this.setState('idle');
  }

  detach(): void {
    this.unload();
    this.video = null;
    this.audio.detachNativeMedia();
    this.target = null;
  }

  load(source: SourceOptions): void {
    if (this.disposed) return;
    if (!this.video) {
      this.emitFatal(ErrorCode.TARGET_INVALID, 'load() called before attach()');
      return;
    }
    if (source.protocol !== 'webrtc') {
      this.emitFatal(ErrorCode.PROTOCOL_UNSUPPORTED,
        `Expected protocol "webrtc", got ${source.protocol}`);
      return;
    }

    this.unload();
    this.source = source;
    this.reconnectAttempts = 0;
    this.iceRestartAttempts = 0;
    this.lastError = undefined;
    const id = ++this.runId;
    if (source.preferredCodec === 'h265' && !supportsWebRtcHevc()) {
      void this.fallbackOrFail(id, ErrorCode.WEBRTC_HEVC_UNSUPPORTED,
        'The browser does not advertise H.265/HEVC WebRTC receive support');
      return;
    }
    void this.startWebRtc(id);
  }

  unload(): void {
    ++this.runId;
    this.clearTimers();
    this.abortSignaling();
    this.clearVideoListeners();
    this.firstFrameSeen = false;
    this.reconnectAttempts = 0;
    this.iceRestartAttempts = 0;
    this.iceRestartInProgress = false;

    if (this.mse) {
      this.mse.dispose();
      this.mse = null;
    }
    this.closePeerConnection();
    this.clearVideoStream();
    this.active = null;
    this.stats = { backend: 'webrtc', fps: 0, dropped: 0 };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
    this.removeAllListeners();
  }

  feedVideoConfig(_config: VideoConfig): void { /* 管线自行管理 */ }
  feedVideoPacket(_packet: VideoPacket): void { /* 管线自行管理 */ }
  feedAudioConfig(_config: AudioConfig): void { /* 管线自行管理 */ }
  feedAudioPacket(_packet: AudioPacket): void { /* 管线自行管理 */ }

  resize(size: { w: number; h: number }): void {
    if (!this.video) return;
    this.video.style.width = `${size.w}px`;
    this.video.style.height = `${size.h}px`;
  }

  setFitMode(mode: 'contain' | 'stretch'): void {
    this.fitMode = mode;
    this.applyObjectFit();
    this.mse?.setFitMode(mode);
  }

  renderPlaceholder(status: RenderStatus): void {
    if (this.active === 'mse') {
      this.mse?.renderPlaceholder(status);
      return;
    }
  }

  getStats(): RenderPipelineStats {
    if (this.active === 'mse' && this.mse) return this.mse.getStats();
    return { ...this.stats };
  }

  // ---------- 状态机 ----------

  private setState(next: RenderStatus, error?: PipelineError): void {
    if (this.state === next && !error) return;
    this.state = next;
    this.lastError = error;
    this.emit('state', { status: next, error });
  }

  private emitFatal(code: ErrorCode, message: string, detail?: unknown): void {
    this.active = null;
    const err: PipelineError = { code, severity: classifyError(code), message, detail };
    this.lastError = err;
    this.setState('error', err);
    this.emit('error', { code, severity: err.severity, fatal: true, message, detail });
  }

  private emitReconnecting(code: ErrorCode, message: string, detail?: unknown): void {
    const err: PipelineError = { code, severity: classifyError(code), message, detail };
    this.lastError = err;
    this.setState('reconnecting', err);
    // recoverable：不要作为 fatal 发出，是否告警由 UI 决定。
    this.emit('error', { code, severity: err.severity, fatal: false, message, detail });
  }

  // ---------- WebRTC 编排 ----------

  private async startWebRtc(id: number): Promise<void> {
    const source = this.source;
    const video = this.video;
    if (!source || !video || !this.isCurrent(id)) return;

    if (typeof RTCPeerConnection === 'undefined') {
      await this.fallbackOrFail(id, ErrorCode.WEBRTC_UNSUPPORTED,
        'RTCPeerConnection is unavailable in this browser');
      return;
    }

    const generation = ++this.connectionGeneration;
    this.firstFrameSeen = false;
    this.stopVideoClock();
    this.clearVideoListeners();
    this.clearFirstFrameTimer();
    this.active = 'webrtc';
    this.emit('configured', { backend: this.backend });
    this.setState('connecting');
    this.installFrozenWatchdog();

    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection({ iceServers: source.iceServers ?? [] });
      this.pc = pc;
      const videoTransceiver = pc.addTransceiver('video', { direction: 'recvonly' });
      if (source.receiveAudio) pc.addTransceiver('audio', { direction: 'recvonly' });
      this.prioritizeHevc(videoTransceiver, source.preferredCodec);

      pc.ontrack = (event) => {
        if (!this.isCurrentConnection(id, generation, pc)) return;
        // 不依赖服务端是否把音视频放进同一个 MediaStream：统一汇总全部远端轨道。
        const stream = this.remoteStream ?? new MediaStream();
        if (!stream.getTracks().some((track) => track.id === event.track.id)) stream.addTrack(event.track);
        this.remoteStream = stream;
        // 音频可能先到。在真正绑定视频轨道前不要启动视频看门狗。
        if (event.track.kind !== 'video') return;
        this.clearTrackTimer();
        video.srcObject = stream;
        void video.play().catch(() => undefined);
        this.installFirstFrameWatch(id, generation);
      };
      pc.oniceconnectionstatechange = () => {
        if (!this.isCurrentConnection(id, generation, pc)) return;
        if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
          this.markIceConnected();
        } else if (pc.iceConnectionState === 'failed') {
          void this.restartIceOrFail(id, ErrorCode.WEBRTC_ICE_FAILED, 'ICE connection failed');
        } else if (pc.iceConnectionState === 'disconnected') {
          this.scheduleIceRestart(id, ErrorCode.WEBRTC_ICE_DISCONNECTED, 'ICE connection disconnected');
        }
      };
      pc.onconnectionstatechange = () => {
        if (!this.isCurrentConnection(id, generation, pc)) return;
        if (pc.connectionState === 'connected') {
          this.markIceConnected();
        } else if (pc.connectionState === 'failed') {
          void this.restartIceOrFail(id, ErrorCode.WEBRTC_CONNECTION_FAILED, 'PeerConnection failed');
        } else if (pc.connectionState === 'disconnected') {
          this.scheduleIceRestart(id, ErrorCode.WEBRTC_CONNECTION_DISCONNECTED, 'PeerConnection disconnected');
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGatheringComplete(pc, DEFAULT_ICE_GATHERING_TIMEOUT_MS);
      if (!this.isCurrentConnection(id, generation, pc)) return;
      const answer = await this.requestAnswer(source, pc.localDescription?.sdp ?? offer.sdp ?? '');
      if (!this.isCurrentConnection(id, generation, pc)) return;
      this.installTrackWatch(id);
      await pc.setRemoteDescription(answer);
    } catch (err) {
      const sig = this.resolveSignalingCode(err);
      await this.handleWebRtcFailure(id, sig.code, sig.message, err);
    }
  }

  private installFirstFrameWatch(id: number, generation: number): void {
    const video = this.video;
    const source = this.source;
    if (!video || !source || !this.isCurrent(id)) return;
    this.clearVideoListeners();
    this.clearFirstFrameTimer();
    this.setState('buffering');
    const markPlaying = () => this.markFirstFrame(id, generation);
    for (const event of ['loadeddata', 'playing', 'canplay']) {
      video.addEventListener(event, markPlaying, { once: true });
      this.removeVideoListeners.push(() => video.removeEventListener(event, markPlaying));
    }
    if (typeof video.requestVideoFrameCallback === 'function') {
      const callback = () => this.markFirstFrame(id, generation);
      video.requestVideoFrameCallback(callback);
    }
    this.firstFrameTimer = window.setTimeout(() => {
      void this.handleWebRtcFailure(id, ErrorCode.WEBRTC_FIRST_FRAME_TIMEOUT,
        `No decoded video frame within ${source.firstFrameTimeoutMs ?? DEFAULT_FIRST_FRAME_TIMEOUT_MS}ms`);
    }, source.firstFrameTimeoutMs ?? DEFAULT_FIRST_FRAME_TIMEOUT_MS);
  }

  private markFirstFrame(id: number, generation: number): void {
    if (!this.isCurrent(id) || generation !== this.connectionGeneration || this.firstFrameSeen) return;
    this.firstFrameSeen = true;
    this.clearFirstFrameTimer();
    this.clearFrozenWatchdog();
    this.lastError = undefined;
    this.setState('playing');
    this.startVideoClock(id);
    this.startStatsCollection(id);
  }

  private startVideoClock(id: number): void {
    const video = this.video;
    if (!video || !this.isCurrent(id) || this.videoFrameCallbackId !== null || this.videoClockTimer !== null) return;
    if (typeof video.requestVideoFrameCallback === 'function') {
      const tick: VideoFrameRequestCallback = (_now, metadata) => {
        this.videoFrameCallbackId = null;
        if (!this.video || !this.isCurrent(id) || this.active !== 'webrtc') return;
        if (Number.isFinite(metadata.mediaTime)) {
          this.emit('frame', { pts: metadata.mediaTime * 1000, duration: 0 });
        }
        this.videoFrameCallbackId = this.video.requestVideoFrameCallback(tick);
      };
      this.videoFrameCallbackId = video.requestVideoFrameCallback(tick);
      return;
    }
    this.videoClockTimer = window.setInterval(() => {
      if (!this.video || !this.isCurrent(id) || this.active !== 'webrtc') return;
      const mediaTime = this.video.currentTime;
      if (Number.isFinite(mediaTime) && mediaTime !== this.lastVideoMediaTime) {
        this.lastVideoMediaTime = mediaTime;
        this.emit('frame', { pts: mediaTime * 1000, duration: 0 });
      }
    }, 100);
  }

  private installTrackWatch(id: number): void {
    const timeoutMs = this.source?.firstFrameTimeoutMs ?? DEFAULT_FIRST_FRAME_TIMEOUT_MS;
    this.clearTrackTimer();
    this.trackTimer = window.setTimeout(() => {
      void this.handleWebRtcFailure(id, ErrorCode.WEBRTC_TRACK_TIMEOUT,
        `No video track arrived within ${timeoutMs}ms after SDP negotiation`);
    }, timeoutMs);
  }

  private scheduleIceRestart(id: number, code: ErrorCode, message: string): void {
    if (!this.isCurrent(id) || this.iceRecoveryTimer !== null || this.iceRestartInProgress) return;
    const graceMs = this.source?.iceDisconnectGraceMs ?? DEFAULT_ICE_DISCONNECT_GRACE_MS;
    this.emitReconnecting(code, message);
    this.iceRecoveryTimer = window.setTimeout(() => {
      this.iceRecoveryTimer = null;
      void this.restartIceOrFail(id, code, `${message} for ${graceMs}ms`);
    }, graceMs);
  }

  private async restartIceOrFail(id: number, code: ErrorCode, message: string): Promise<void> {
    const pc = this.pc;
    const source = this.source;
    if (!pc || !source || !this.isCurrent(id) || this.active !== 'webrtc' || this.iceRestartInProgress) return;
    if (isIceConnected(pc)) {
      this.markIceConnected();
      return;
    }
    if (this.iceRestartAttempts >= (source.maxIceRestartAttempts ?? 2)) {
      await this.handleWebRtcFailure(id, code, `${message}; ICE restart attempts exhausted`);
      return;
    }

    this.clearIceRecoveryTimer();
    this.iceRestartInProgress = true;
    this.iceRestartAttempts += 1;
    this.emitReconnecting(code, `ICE restart attempt #${this.iceRestartAttempts}: ${message}`);
    try {
      pc.restartIce();
      const offer = await pc.createOffer({ iceRestart: true });
      await pc.setLocalDescription(offer);
      await waitForIceGatheringComplete(pc, DEFAULT_ICE_GATHERING_TIMEOUT_MS);
      if (!this.isCurrent(id) || this.pc !== pc) return;
      const answer = await this.requestAnswer(source, pc.localDescription?.sdp ?? offer.sdp ?? '');
      if (!this.isCurrent(id) || this.pc !== pc) return;
      await pc.setRemoteDescription(answer);
    } catch (err) {
      if (this.isCurrent(id) && this.pc === pc) {
        const sig = this.resolveSignalingCode(err);
        const failureCode = sig.code === ErrorCode.WEBRTC_NEGOTIATION_FAILED
          ? ErrorCode.WEBRTC_ICE_RESTART_FAILED
          : sig.code;
        await this.handleWebRtcFailure(id, failureCode, sig.message, err);
      }
      return;
    } finally {
      this.iceRestartInProgress = false;
    }

    if (!this.isCurrent(id) || this.pc !== pc) return;
    if (isIceConnected(pc)) {
      this.markIceConnected();
    } else {
      this.scheduleIceRestart(id, ErrorCode.WEBRTC_ICE_RESTART_TIMEOUT, 'ICE restart did not reconnect');
    }
  }

  private markIceConnected(): void {
    this.clearIceRecoveryTimer();
    this.iceRestartAttempts = 0;
    if (this.firstFrameSeen) {
      this.lastError = undefined;
      this.setState('playing');
    }
  }

  private async handleWebRtcFailure(id: number, code: ErrorCode, message: string, detail?: unknown): Promise<void> {
    if (!this.isCurrent(id) || this.active !== 'webrtc') return;
    this.clearTimers();
    this.abortSignaling();
    this.clearVideoListeners();
    this.firstFrameSeen = false;
    this.stopVideoClock();
    this.closePeerConnection();
    this.clearVideoStream();

    if (this.source?.preferredCodec === 'h265') {
      await this.fallbackOrFail(id, code, message);
      return;
    }
    this.scheduleReconnectOrFail(id, code, message);
    void detail;
  }

  /**
   * 将信令抛出的错误转换为结构化错误码。
   * 供 `startWebRtc` 和 `restartIceOrFail` 使用，以补充 `WEBRTC_NEGOTIATION_FAILED`。
   */
  private resolveSignalingCode(error: unknown): { code: ErrorCode; message: string } {
    if (error instanceof Error) {
      const code = (error as Error & { code?: ErrorCode }).code;
      if (code) return { code, message: error.message };
    }
    return { code: ErrorCode.WEBRTC_NEGOTIATION_FAILED, message: errorMessage(error) };
  }

  private async fallbackOrFail(id: number, code: ErrorCode, message: string): Promise<void> {
    if (!this.isCurrent(id)) return;
    const fallback = this.source?.fallback;
    if (!fallback) {
      this.emitFatal(code, message);
      return;
    }
    if (!isMseFlvProtocol(fallback.protocol)) {
      this.emitFatal(ErrorCode.WEBRTC_FALLBACK_PROTOCOL_INVALID,
        `Fallback must be ws-flv/http-flv, got ${fallback.protocol}`);
      return;
    }
    if (!this.target || this.target.kind !== 'video') {
      this.emitFatal(ErrorCode.WEBRTC_FALLBACK_TARGET_INVALID,
        'WS-FLV/MSE fallback requires a video target');
      return;
    }

    this.stopVideoClock();
    this.setState('reconnecting', { code, severity: classifyError(code), message,
      detail: { fallback: fallback.protocol } });
    this.active = 'mse';
    this.stats = { backend: 'mse', fps: 0, dropped: 0 };
    const mse = new MpegtsRendererPipeline({
      slotId: `${this.slotId}-fallback`,
      audio: this.audio,
      assets: this.assets,
      videoBuffer: this.videoBuffer,
      isLive: this.isLive,
    });
    this.mse = mse;
    mse.on('configured', (event) => this.emit('configured', event));
    mse.on('frame', (event) => this.emit('frame', event));
    mse.on('state', (event) => this.setState(event.status, event.error));
    mse.on('error', (event) => this.emit('error', event));
    try {
      await mse.attach(this.target);
      mse.setFitMode(this.fitMode);
      mse.load(fallback);
    } catch (err) {
      this.emitFatal(ErrorCode.WEBRTC_FALLBACK_FAILED,
        `${code}: ${message}; ${errorMessage(err)}`, err);
    }
  }

  private scheduleReconnectOrFail(id: number, code: ErrorCode, message: string): void {
    const source = this.source;
    if (!source?.autoReconnect || reconnectExhausted(this.reconnectAttempts, source.maxReconnectAttempts ?? 3)) {
      this.emitFatal(ErrorCode.WEBRTC_RECONNECT_EXHAUSTED,
        `${code}: ${message} (attempts=${this.reconnectAttempts})`);
      return;
    }
    this.reconnectAttempts += 1;
    const baseDelay = source.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    const delay = reconnectDelayMs(this.slotId, baseDelay, this.reconnectAttempts);
    this.emitReconnecting(code, `${message}; retry #${this.reconnectAttempts} in ${delay}ms`,
      { attempt: this.reconnectAttempts, baseDelay, delay });
    this.reconnectTimer = window.setTimeout(() => {
      if (!this.isCurrent(id)) return;
      void this.startWebRtc(id);
    }, delay);
  }

  private prioritizeHevc(transceiver: RTCRtpTransceiver, codec: SourceOptions['preferredCodec']): void {
    if (codec !== 'h265' || typeof RTCRtpReceiver === 'undefined' || !RTCRtpReceiver.getCapabilities) return;
    const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs;
    if (!codecs?.length || typeof transceiver.setCodecPreferences !== 'function') return;
    const hevc = codecs.filter((item) => /h265|hevc/i.test(item.mimeType));
    if (hevc.length === 0) return;
    try {
      transceiver.setCodecPreferences([...hevc, ...codecs.filter((item) => !/h265|hevc/i.test(item.mimeType))]);
    } catch {
      // codec 偏好仅作提示，最终仍以协商结果为准。
    }
  }

  private startStatsCollection(id: number): void {
    this.statsTimer = window.setInterval(() => {
      void this.collectStats(id);
    }, 1000);
  }

  private async collectStats(id: number): Promise<void> {
    const pc = this.pc;
    if (!pc || !this.isCurrent(id) || this.active !== 'webrtc') return;
    const reports = await pc.getStats();
    reports.forEach((report) => {
      if (report.type !== 'inbound-rtp' || report.kind !== 'video') return;
      if (typeof report.framesPerSecond === 'number') this.stats.fps = report.framesPerSecond;
      if (typeof report.framesDropped === 'number') this.stats.dropped = report.framesDropped;
    });
  }

  private closePeerConnection(): void {
    const pc = this.pc;
    this.pc = null;
    if (!pc) return;
    pc.ontrack = null;
    pc.oniceconnectionstatechange = null;
    pc.onconnectionstatechange = null;
    try { pc.close(); } catch { /* 忽略 */ }
  }

  private clearVideoStream(): void {
    if (!this.video) return;
    try { this.video.pause(); } catch { /* 忽略 */ }
    if (this.video.srcObject) this.video.srcObject = null;
    this.remoteStream = null;
  }

  private clearTimers(): void {
    this.clearTrackTimer();
    this.clearFirstFrameTimer();
    this.clearIceRecoveryTimer();
    this.clearFrozenWatchdog();
    if (this.statsTimer !== null) window.clearInterval(this.statsTimer);
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.statsTimer = null;
    this.reconnectTimer = null;
    this.stopVideoClock();
  }

  private stopVideoClock(): void {
    if (this.video && this.videoFrameCallbackId !== null
      && typeof this.video.cancelVideoFrameCallback === 'function') {
      this.video.cancelVideoFrameCallback(this.videoFrameCallbackId);
    }
    if (this.videoClockTimer !== null) window.clearInterval(this.videoClockTimer);
    this.videoFrameCallbackId = null;
    this.videoClockTimer = null;
    this.lastVideoMediaTime = -1;
  }

  private clearTrackTimer(): void {
    if (this.trackTimer !== null) window.clearTimeout(this.trackTimer);
    this.trackTimer = null;
  }

  private clearFirstFrameTimer(): void {
    if (this.firstFrameTimer !== null) window.clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = null;
  }

  private clearIceRecoveryTimer(): void {
    if (this.iceRecoveryTimer !== null) window.clearTimeout(this.iceRecoveryTimer);
    this.iceRecoveryTimer = null;
  }

  private clearFrozenWatchdog(): void {
    if (this.frozenWatchdogTimer !== null) window.clearTimeout(this.frozenWatchdogTimer);
    this.frozenWatchdogTimer = null;
  }

  /**
   * 看门狗：如果经过指定秒数仍未收到第一帧并进入 `playing`，
   * 则暴露 `frozen` 状态，让 UI 显示不同提示。
   */
  private installFrozenWatchdog(): void {
    this.clearFrozenWatchdog();
    const timeoutMs = this.source?.firstFrameTimeoutMs ?? DEFAULT_FIRST_FRAME_TIMEOUT_MS;
    const jitter = slotIdJitterMs(this.slotId, 200);
    this.frozenWatchdogTimer = window.setTimeout(() => {
      this.frozenWatchdogTimer = null;
      if (this.state !== 'playing' && this.state !== 'error' && this.state !== 'paused') {
        this.setState('frozen', this.lastError);
      }
    }, timeoutMs * 2 + jitter);
  }

  private clearVideoListeners(): void {
    for (const remove of this.removeVideoListeners.splice(0)) remove();
  }

  private isCurrentConnection(id: number, generation: number, pc: RTCPeerConnection): boolean {
    return this.isCurrent(id) && generation === this.connectionGeneration && this.pc === pc;
  }

  private async requestAnswer(source: SourceOptions, offerSdp: string): Promise<RTCSessionDescriptionInit> {
    this.abortSignaling();
    const controller = new AbortController();
    this.signalingController = controller;
    const timeout = window.setTimeout(
      () => controller.abort(),
      source.signalingTimeoutMs ?? DEFAULT_SIGNALING_TIMEOUT_MS,
    );
    try {
      return await requestZlmAnswer(this.slotId, source, offerSdp, controller.signal);
    } finally {
      window.clearTimeout(timeout);
      if (this.signalingController === controller) this.signalingController = null;
    }
  }

  private abortSignaling(): void {
    this.signalingController?.abort();
    this.signalingController = null;
  }

  private applyObjectFit(): void {
    if (this.video) this.video.style.objectFit = this.fitMode === 'stretch' ? 'fill' : 'contain';
  }

  private isCurrent(id: number): boolean {
    return !this.disposed && id === this.runId;
  }
}

function supportsWebRtcHevc(): boolean {
  try {
    return RTCRtpReceiver.getCapabilities('video')?.codecs.some((codec) => /h265|hevc/i.test(codec.mimeType)) ?? false;
  } catch {
    return false;
  }
}

/**
 * 将 offer SDP 发送到配置的信令端点并返回 answer。
 * 抛出的 Error 的 `code` 属性是 {@link ErrorCode} 值，
 * 调用方可将其交给 `emitFatal` / `emitReconnecting` 处理。
 */
async function requestZlmAnswer(
  slotId: string,
  source: SourceOptions,
  offerSdp: string,
  signal: AbortSignal,
): Promise<RTCSessionDescriptionInit> {
  const endpoint = toHttpUrl(source.url);
  const headers = new Headers(source.headers);
  let response: Response;
  try {
    if (source.signaling === 'whep') {
      headers.set('Content-Type', 'application/sdp');
      headers.set('Accept', 'application/sdp');
      response = await fetch(endpoint, { method: 'POST', headers, body: offerSdp, signal });
      if (!response.ok) {
        throw new SignalingHttpError(response.status, `WHEP request failed: HTTP ${response.status}`);
      }
      return { type: 'answer', sdp: await response.text() };
    }

    // ZLMediaKit 的 /index/api/webrtc 端点接收原始 offer SDP，
    // 并返回包含 answer SDP 的 JSON 对象。
    headers.set('Content-Type', 'application/sdp');
    headers.set('Accept', 'application/json');
    response = await fetch(endpoint, {
      method: 'POST', headers, body: offerSdp,
      signal,
    });
    if (!response.ok) {
      throw new SignalingHttpError(response.status, `ZLM WebRTC request failed: HTTP ${response.status}`);
    }
    const answer = await response.json() as ZlmAnswer;
    if (answer.code !== undefined && answer.code !== 0) {
      const err = new Error(`ZLM WebRTC rejected offer: ${answer.msg ?? `code ${answer.code}`}`);
      (err as Error & { code?: ErrorCode }).code = ErrorCode.WEBRTC_SIGNALING_BAD_SDP;
      throw err;
    }
    if (!answer.sdp) {
      const err = new Error('ZLM WebRTC response does not include answer sdp');
      (err as Error & { code?: ErrorCode }).code = ErrorCode.WEBRTC_SIGNALING_BAD_SDP;
      throw err;
    }
    return { type: 'answer', sdp: answer.sdp };
  } catch (error) {
    // SignalingHttpError 原样抛出；其他错误包装为 SIGNALLING_FAILED。
    if (error instanceof SignalingHttpError) {
      throw error;
    }
    if (error instanceof Error && (error as Error & { code?: ErrorCode }).code) {
      throw error;
    }
    const err = new SignalingError(`Signaling request failed (${slotId}): ${errorMessage(error)}`);
    throw err;
  }
}

class SignalingHttpError extends Error {
  readonly httpStatus: number;
  readonly signalingCode: ErrorCode;
  constructor(status: number, message: string) {
    super(message);
    this.httpStatus = status;
    if (status === 401 || status === 403) {
      this.signalingCode = ErrorCode.WEBRTC_SIGNALING_AUTH_FAILED;
    } else {
      this.signalingCode = ErrorCode.WEBRTC_SIGNALING_FAILED;
    }
  }
}

class SignalingError extends Error {
  readonly signalingCode: ErrorCode = ErrorCode.WEBRTC_SIGNALING_FAILED;
}

function waitForIceGatheringComplete(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = window.setTimeout(done, timeoutMs);
    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    function done(): void {
      window.clearTimeout(timeout);
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      resolve();
    }
    pc.addEventListener('icegatheringstatechange', onStateChange);
  });
}

function toHttpUrl(url: string): string {
  if (url.startsWith('webrtc://')) {
    return `${location.protocol === 'https:' ? 'https' : 'http'}://${url.slice('webrtc://'.length)}`;
  }
  return url;
}

function isIceConnected(pc: RTCPeerConnection): boolean {
  return pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
