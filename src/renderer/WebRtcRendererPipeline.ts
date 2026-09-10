/**
 * ZLM WebRTC renderer with an explicit WS-FLV/MSE fallback.
 *
 * Standard WebRTC stays browser-native: RTP, jitter buffering and decode are
 * deliberately not routed through the project's FLV demuxer or DecoderWorker.
 *
 * State machine (authoritative):
 *   idle → connecting → buffering → playing
 *                ↓               ↓
 *        reconnecting        reconnecting (ICE restart / fallback MSE)
 *                              ↓
 *                            playing | error | frozen
 *
 * Errors are emitted via the structured `state` event (`error` field) and the
 * legacy `error` event; consumers can branch on `code` (see `error-code.ts`).
 */

import { MpegtsRendererPipeline } from './MpegtsRendererPipeline';
import type { SourceOptions } from '../shared/protocol';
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

type ActivePipeline = 'webrtc' | 'mse' | null;

interface ZlmAnswer {
  code?: number;
  msg?: string;
  sdp?: string;
  type?: RTCSdpType;
}

export interface WebRtcRendererPipelineOptions {
  slotId?: string;
}

export class WebRtcRendererPipeline extends RenderPipelineEmitter implements RenderPipeline {
  readonly backend = 'webrtc' as const;
  readonly ownsTransport = true;

  private readonly slotId: string;
  private video: HTMLVideoElement | null = null;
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
  private iceRestartAttempts = 0;
  private iceRestartInProgress = false;
  private firstFrameSeen = false;
  /** Frozen-detection watchdog: if no first frame within timeout, mark `frozen`. */
  private frozenWatchdogTimer: number | null = null;
  private removeVideoListeners: Array<() => void> = [];
  private stats: RenderPipelineStats = {
    backend: 'webrtc',
    rendered: false,
    fps: 0,
    dropped: 0,
    bufferAheadSec: 0,
  };
  private state: RenderStatus = 'idle';
  private lastError: PipelineError | undefined;

  constructor(opts: WebRtcRendererPipelineOptions = {}) {
    super();
    this.slotId = opts.slotId ?? 'webrtc-unknown';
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
    this.applyObjectFit();
    this.setState('idle');
  }

  detach(): void {
    this.unload();
    this.video = null;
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
    this.stats = { backend: 'webrtc', rendered: false, fps: 0, dropped: 0, bufferAheadSec: 0 };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
    this.removeAllListeners();
  }

  feedVideoConfig(_config: VideoConfig): void { /* self-managed */ }
  feedVideoPacket(_packet: VideoPacket): void { /* self-managed */ }
  feedAudioConfig(_config: AudioConfig): void { /* self-managed */ }
  feedAudioPacket(_packet: AudioPacket): void { /* self-managed */ }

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
    if (!this.video) return;
    const fills: Record<RenderStatus, string> = {
      idle: '#1f2933',
      paused: '#2c3340',
      error: '#3a1d1d',
      'no-signal': '#222',
      buffering: '#1c2733',
      reconnecting: '#1c2733',
      frozen: '#3a2a1d',
      connecting: '#1c2733',
      playing: '#000',
    };
    this.video.style.background = fills[status];
  }

  getStats(): RenderPipelineStats {
    if (this.active === 'mse' && this.mse) return this.mse.getStats();
    return { ...this.stats };
  }

  // ---------- state machine ----------

  private setState(next: RenderStatus, error?: PipelineError): void {
    if (this.state === next && !error) return;
    this.state = next;
    this.lastError = error;
    this.emit('state', { status: next, error });
    if (next === 'buffering' || next === 'reconnecting' || next === 'connecting') {
      this.emit('buffering', undefined);
    }
    if (next === 'playing') this.emit('playing', undefined);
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
    // recoverable: do not emit as fatal; UI can decide whether to alert.
    this.emit('error', { code, severity: err.severity, fatal: false, message, detail });
  }

  // ---------- WebRTC orchestration ----------

  private async startWebRtc(id: number): Promise<void> {
    const source = this.source;
    const video = this.video;
    if (!source || !video || !this.isCurrent(id)) return;

    if (typeof RTCPeerConnection === 'undefined') {
      await this.fallbackOrFail(id, ErrorCode.WEBRTC_UNSUPPORTED,
        'RTCPeerConnection is unavailable in this browser');
      return;
    }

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
        if (!this.isCurrent(id) || this.pc !== pc) return;
        // Audio can arrive first. Do not start the video watchdog until the
        // actual video track has been attached.
        if (event.track.kind !== 'video') return;
        this.clearTrackTimer();
        const stream = event.streams[0] ?? new MediaStream([event.track]);
        video.srcObject = stream;
        void video.play().catch(() => undefined);
        this.installFirstFrameWatch(id);
      };
      pc.oniceconnectionstatechange = () => {
        if (!this.isCurrent(id) || this.pc !== pc) return;
        if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
          this.markIceConnected();
        } else if (pc.iceConnectionState === 'failed') {
          void this.restartIceOrFail(id, ErrorCode.WEBRTC_ICE_FAILED, 'ICE connection failed');
        } else if (pc.iceConnectionState === 'disconnected') {
          this.scheduleIceRestart(id, ErrorCode.WEBRTC_ICE_DISCONNECTED, 'ICE connection disconnected');
        }
      };
      pc.onconnectionstatechange = () => {
        if (!this.isCurrent(id) || this.pc !== pc) return;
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
      await waitForIceGatheringComplete(pc, 4000);
      if (!this.isCurrent(id)) return;
      const answer = await requestZlmAnswer(this.slotId, source, pc.localDescription?.sdp ?? offer.sdp ?? '');
      if (!this.isCurrent(id)) return;
      this.installTrackWatch(id);
      await pc.setRemoteDescription(answer);
    } catch (err) {
      const sig = this.resolveSignalingCode(err);
      await this.handleWebRtcFailure(id, sig.code, sig.message, err);
    }
  }

  private installFirstFrameWatch(id: number): void {
    const video = this.video;
    const source = this.source;
    if (!video || !source || !this.isCurrent(id)) return;
    this.clearVideoListeners();
    this.clearFirstFrameTimer();
    this.setState('buffering');
    const markPlaying = () => this.markFirstFrame(id);
    for (const event of ['loadeddata', 'playing', 'canplay']) {
      video.addEventListener(event, markPlaying, { once: true });
      this.removeVideoListeners.push(() => video.removeEventListener(event, markPlaying));
    }
    if (typeof video.requestVideoFrameCallback === 'function') {
      const callback = () => this.markFirstFrame(id);
      video.requestVideoFrameCallback(callback);
    }
    this.firstFrameTimer = window.setTimeout(() => {
      void this.handleWebRtcFailure(id, ErrorCode.WEBRTC_FIRST_FRAME_TIMEOUT,
        `No decoded video frame within ${source.firstFrameTimeoutMs ?? 8000}ms`);
    }, source.firstFrameTimeoutMs ?? 8000);
  }

  private markFirstFrame(id: number): void {
    if (!this.isCurrent(id) || this.firstFrameSeen) return;
    this.firstFrameSeen = true;
    this.clearFirstFrameTimer();
    this.clearFrozenWatchdog();
    this.lastError = undefined;
    this.stats.rendered = true;
    this.setState('playing');
    this.startStatsCollection(id);
  }

  private installTrackWatch(id: number): void {
    const timeoutMs = this.source?.firstFrameTimeoutMs ?? 8000;
    this.clearTrackTimer();
    this.trackTimer = window.setTimeout(() => {
      void this.handleWebRtcFailure(id, ErrorCode.WEBRTC_TRACK_TIMEOUT,
        `No video track arrived within ${timeoutMs}ms after SDP negotiation`);
    }, timeoutMs);
  }

  private scheduleIceRestart(id: number, code: ErrorCode, message: string): void {
    if (!this.isCurrent(id) || this.iceRecoveryTimer !== null || this.iceRestartInProgress) return;
    const graceMs = this.source?.iceDisconnectGraceMs ?? 5000;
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
      await waitForIceGatheringComplete(pc, 4000);
      if (!this.isCurrent(id) || this.pc !== pc) return;
      const answer = await requestZlmAnswer(this.slotId, source, pc.localDescription?.sdp ?? offer.sdp ?? '');
      if (!this.isCurrent(id) || this.pc !== pc) return;
      await pc.setRemoteDescription(answer);
    } catch (err) {
      if (this.isCurrent(id) && this.pc === pc) {
        const sig = this.resolveSignalingCode(err);
        const code = sig.code === ErrorCode.WEBRTC_NEGOTIATION_FAILED
          ? ErrorCode.WEBRTC_ICE_RESTART_FAILED
          : sig.code;
        await this.handleWebRtcFailure(id, code, sig.message, err);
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
    this.clearVideoListeners();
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
   * Translate a signaling-thrown error into a structured code. Used by
   * `startWebRtc` and `restartIceOrFail` to enrich `WEBRTC_NEGOTIATION_FAILED`.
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
    if (!isFlvProtocol(fallback.protocol)) {
      this.emitFatal(ErrorCode.WEBRTC_FALLBACK_PROTOCOL_INVALID,
        `Fallback must be ws-flv/http-flv/https-flv, got ${fallback.protocol}`);
      return;
    }
    if (!this.target || this.target.kind !== 'video') {
      this.emitFatal(ErrorCode.WEBRTC_FALLBACK_TARGET_INVALID,
        'WS-FLV/MSE fallback requires a video target');
      return;
    }

    this.emit('fallback', { from: 'webrtc', to: 'mse', code, message });
    this.setState('reconnecting', { code, severity: classifyError(code), message,
      detail: { fallback: fallback.protocol } });
    this.active = 'mse';
    this.stats = { backend: 'mse', rendered: false, fps: 0, dropped: 0, bufferAheadSec: 0 };
    const mse = new MpegtsRendererPipeline({ slotId: `${this.slotId}-fallback` });
    this.mse = mse;
    mse.on('configured', (event) => this.emit('configured', event));
    mse.on('frame', (event) => this.emit('frame', event));
    mse.on('buffering', () => this.emit('buffering', undefined));
    mse.on('playing', () => { this.lastError = undefined; this.setState('playing'); });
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
    if (!source?.autoReconnect || (source.maxReconnectAttempts !== 0 && this.reconnectAttempts >= (source.maxReconnectAttempts ?? 3))) {
      this.emitFatal(ErrorCode.WEBRTC_RECONNECT_EXHAUSTED,
        `${code}: ${message} (attempts=${this.reconnectAttempts})`);
      return;
    }
    this.reconnectAttempts += 1;
    const baseDelay = (source.reconnectDelayMs ?? 1000) * this.reconnectAttempts;
    const jitter = slotIdJitterMs(this.slotId, 500);
    const delay = baseDelay + jitter;
    this.emitReconnecting(code, `${message}; retry #${this.reconnectAttempts} in ${delay}ms`,
      { attempt: this.reconnectAttempts, baseDelay, jitter });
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
      // Codec preference is advisory. Negotiation remains the authoritative test.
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
    try { pc.close(); } catch { /* ignore */ }
  }

  private clearVideoStream(): void {
    if (!this.video) return;
    try { this.video.pause(); } catch { /* ignore */ }
    if (this.video.srcObject) this.video.srcObject = null;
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
   * Watchdog: if the pipeline never reaches `playing` after this many seconds
   * without a first frame, surface `frozen` so UI can show a distinct state.
   */
  private installFrozenWatchdog(): void {
    this.clearFrozenWatchdog();
    const timeoutMs = this.source?.firstFrameTimeoutMs ?? 8000;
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

  private applyObjectFit(): void {
    if (this.video) this.video.style.objectFit = this.fitMode === 'stretch' ? 'fill' : 'contain';
  }

  private isCurrent(id: number): boolean {
    return !this.disposed && id === this.runId;
  }
}

export function supportsWebRtcHevc(): boolean {
  try {
    return RTCRtpReceiver.getCapabilities('video')?.codecs.some((codec) => /h265|hevc/i.test(codec.mimeType)) ?? false;
  } catch {
    return false;
  }
}

/**
 * Send the offer SDP to the configured signaling endpoint and return the
 * answer. Throws an Error whose `code` attribute is a {@link ErrorCode} value
 * so callers can route it through `emitFatal` / `emitReconnecting`.
 */
async function requestZlmAnswer(
  slotId: string,
  source: SourceOptions,
  offerSdp: string,
): Promise<RTCSessionDescriptionInit> {
  const endpoint = toHttpUrl(source.url);
  const headers = new Headers(source.headers);
  let response: Response;
  try {
    if (source.signaling === 'whep') {
      headers.set('Content-Type', 'application/sdp');
      headers.set('Accept', 'application/sdp');
      response = await fetch(endpoint, { method: 'POST', headers, body: offerSdp });
      if (!response.ok) {
        throw new SignalingHttpError(response.status, `WHEP request failed: HTTP ${response.status}`);
      }
      return { type: 'answer', sdp: await response.text() };
    }

    // ZLMediaKit's /index/api/webrtc endpoint consumes the raw offer SDP and
    // returns a JSON object containing the answer SDP.
    headers.set('Content-Type', 'application/sdp');
    headers.set('Accept', 'application/json');
    response = await fetch(endpoint, {
      method: 'POST', headers, body: offerSdp,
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
    return { type: answer.type === 'answer' ? 'answer' : 'answer', sdp: answer.sdp };
  } catch (error) {
    // Re-throw SignalingHttpError as-is; wrap other errors as SIGNALLING_FAILED.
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
    } else if (status === 404) {
      this.signalingCode = ErrorCode.WEBRTC_SIGNALING_FAILED;
    } else if (status >= 500) {
      this.signalingCode = ErrorCode.WEBRTC_SIGNALING_FAILED;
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

function isFlvProtocol(protocol: string): boolean {
  return protocol === 'ws-flv' || protocol === 'http-flv' || protocol === 'https-flv';
}

function isIceConnected(pc: RTCPeerConnection): boolean {
  return pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Map a thrown signaling error to our internal {@link ErrorCode}.
 */
export function signalingErrorCode(error: unknown): ErrorCode {
  if (error instanceof SignalingHttpError) return error.signalingCode;
  if (error instanceof SignalingError) return error.signalingCode;
  if (error instanceof Error) {
    const code = (error as Error & { code?: ErrorCode }).code;
    if (code) return code;
  }
  return ErrorCode.WEBRTC_SIGNALING_FAILED;
}
