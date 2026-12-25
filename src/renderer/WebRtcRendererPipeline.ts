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

import { MseRendererPipeline } from './MseRendererPipeline';
import { AudioEngine } from '../audio/AudioEngine';
import { inboundAudioStats, negotiatedAudioCodecs, preferAudioCodec } from './WebRtcAudio';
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
import { jitterMs } from '../shared/jitter';
import {
  DEFAULT_FIRST_FRAME_TIMEOUT_MS,
  DEFAULT_ICE_DISCONNECT_GRACE_MS,
  DEFAULT_ICE_GATHERING_TIMEOUT_MS,
  DEFAULT_RECONNECT_DELAY_MS,
  DEFAULT_SIGNALING_TIMEOUT_MS,
} from '../shared/defaults';
import { reconnectDelayMs, reconnectExhausted } from '../shared/reconnect-policy';
import { VideoElementView } from './utils/VideoElementView';
import { VideoFrameClock } from './utils/VideoFrameClock';
import {
  negotiateWebRtc,
  releaseWebRtcSession,
  resolveWebRtcSignalingAdapter,
  type WebRtcReleaseReason,
  type WebRtcSignalingAdapter,
} from './WebRtcSignalingAdapter';
import {
  WebRtcControlChannel,
  WebRtcControlError,
  resolveWebRtcControlLabel,
  resolveWebRtcControlProtocol,
  type WebRtcControl,
} from './WebRtcControlChannel';

type ActivePipeline = 'webrtc' | 'mse' | null;

interface ZlmAnswer {
  code?: number;
  msg?: string;
  sdp?: string;
  type?: RTCSdpType;
}

export interface WebRtcRendererPipelineOptions {
  playerId?: string;
  audio?: AudioEngine;
  assets?: DecoderAssetOptions;
  videoBuffer?: number;
  isLive?: boolean;
}

export class WebRtcRendererPipeline extends RenderPipelineEmitter implements RenderPipeline {
  readonly backend = 'webrtc' as const;
  readonly ownsTransport = true;

  private readonly playerId: string;
  private readonly audio: AudioEngine;
  private readonly assets?: DecoderAssetOptions;
  private readonly videoBuffer?: number;
  private readonly isLive?: boolean;
  private video: HTMLVideoElement | null = null;
  private remoteStream: MediaStream | null = null;
  private target: RenderTarget | null = null;
  private pc: RTCPeerConnection | null = null;
  private mse: MseRendererPipeline | null = null;
  private active: ActivePipeline = null;
  private source: SourceOptions | null = null;
  private readonly videoView = new VideoElementView();
  private readonly videoClock = new VideoFrameClock();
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
  /** setSignalingAdapter() 预置的适配器，供候选路在 load() 前注入。 */
  private presetSignalingAdapter: WebRtcSignalingAdapter | null = null;
  /** 本次 load() 解析出的适配器：source.signaling 优先，其次是预置适配器。 */
  private activeSignalingAdapter: WebRtcSignalingAdapter | null = null;
  private signalingSessionId: string | null = null;
  private control: WebRtcControlChannel | null = null;
  private iceRestartAttempts = 0;
  private iceRestartInProgress = false;
  private firstFrameSeen = false;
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
    this.playerId = opts.playerId ?? 'webrtc-unknown';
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
    this.videoView.attach(this.video);
    this.audio.attachNativeMedia(this.video);
    this.audio.setDefaultPath('native');
    this.setState('idle');
  }

  detach(): void {
    this.unload();
    this.video = null;
    this.videoView.detach();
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
    // 每次 load() 重新解析，保证同协议换源时不会沿用上一条线路的适配器。
    this.activeSignalingAdapter = resolveWebRtcSignalingAdapter(
      source.signaling,
      this.presetSignalingAdapter,
    );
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

  /**
   * 在 load() 前注入应用负责的信令交换过程（候选路使用）。
   * 主路也可以直接在 `SourceOptions.signaling` 中传适配器；
   * 未注入时仍走原有 ZLM/WHEP 请求，保证播放器原有 WebRTC 用法不变。
   */
  setSignalingAdapter(adapter: WebRtcSignalingAdapter): void {
    if (this.source || this.pc) throw new Error('Signaling adapter must be set before load()');
    this.presetSignalingAdapter = adapter;
  }

  /** 返回当前 WebRTC 会话的通用控制句柄，MSE 或控制未启用时返回 null。 */
  getControl(): WebRtcControl | null {
    return this.active === 'webrtc' ? this.control : null;
  }

  unload(releaseReason: WebRtcReleaseReason = 'stopped'): void {
    ++this.runId;
    this.clearTimers();
    this.abortSignaling();
    // 业务会话释放是尽力通知；本地 PeerConnection 和计时器不依赖远端接口成功才销毁。
    // 销毁时保留明确原因，供管理端按取消、故障或主动停止区分会话清理策略。
    this.releaseSignalingSession(releaseReason);
    // 释放后再清空，避免下一次 load() 用旧适配器释放新会话。
    this.activeSignalingAdapter = null;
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

  dispose(releaseReason: WebRtcReleaseReason = 'stopped'): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unload(releaseReason);
    this.video = null;
    this.videoView.detach();
    this.audio.detachNativeMedia();
    this.target = null;
    this.removeAllListeners();
  }

  feedVideoConfig(_config: VideoConfig): void { /* 管线自行管理 */ }
  feedVideoPacket(_packet: VideoPacket): void { /* 管线自行管理 */ }
  feedAudioConfig(_config: AudioConfig): void { /* 管线自行管理 */ }
  feedAudioPacket(_packet: AudioPacket): void { /* 管线自行管理 */ }

  resize(size: { w: number; h: number }): void {
    this.videoView.resize(size);
  }

  setFitMode(mode: 'contain' | 'stretch'): void {
    this.videoView.setFitMode(mode);
    this.mse?.setFitMode(mode);
  }

  renderPlaceholder(status: RenderStatus): void {
    if (this.active === 'mse') {
      this.mse?.renderPlaceholder(status);
      return;
    }
    this.videoView.renderPlaceholder(status);
  }

  getStats(): RenderPipelineStats {
    if (this.active === 'mse' && this.mse) return this.mse.getStats();
    const { webRtcAudio } = this.stats;
    return { ...this.stats, media: { ...this.stats.media }, webRtcAudio: webRtcAudio && { ...webRtcAudio } };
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
      if (source.receiveAudio) {
        const audio = pc.addTransceiver('audio', { direction: 'recvonly' });
        preferAudioCodec(audio, source.preferredAudioCodec);
      }
      this.prioritizeHevc(videoTransceiver, source.preferredCodec);
      // DataChannel 必须在 createOffer() 之前创建，确保首次 P2pStart 的 Offer 包含 SCTP 协商信息。
      // 控制层只提供通用 request()，不在组件库内固定 switchStream 等业务命令。
      const controlOptions = source.dataChannelControl;
      if (controlOptions?.enabled) {
        let channel: RTCDataChannel | undefined;
        try {
          // label/protocol 允许按设备固件覆盖；默认值与旧版本保持一致。
          const label = resolveWebRtcControlLabel(controlOptions.label);
          const protocol = resolveWebRtcControlProtocol(controlOptions.protocol);
          channel = pc.createDataChannel(label, {
            protocol,
            ordered: true,
            negotiated: false,
          });
          this.control = new WebRtcControlChannel(channel, controlOptions);
          this.emit('controlChange', { control: this.control });
        } catch (error) {
          // 控制能力不可用时仍允许正常协商视频，单独通知应用，不进入媒体失败回退。
          try { channel?.close(); } catch { /* 控制清理异常不能影响视频协商 */ }
          this.emit('controlChange', {
            control: null,
            error: new WebRtcControlError(errorMessage(error)),
          });
        }
      }

      pc.ontrack = (event) => {
        if (!this.isCurrentConnection(id, generation, pc)) return;
        // 不依赖服务端是否把音视频放进同一个 MediaStream：统一汇总全部远端轨道。
        const stream = this.remoteStream ?? new MediaStream();
        if (!stream.getTracks().some((track) => track.id === event.track.id)) stream.addTrack(event.track);
        this.remoteStream = stream;
        // 音频可能先到。在真正绑定视频轨道前不要启动视频看门狗。
        if (event.track.kind !== 'video') return;
        event.track.onended = () => {
          if (!this.isCurrentConnection(id, generation, pc) || this.active !== 'webrtc') return;
          this.emit('streamEnd', {
            reason: 'track-ended',
            protocol: 'webrtc',
            graceful: true,
            message: 'Remote WebRTC video track ended',
            willReconnect: false,
          });
        };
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
      // 当前设备协议一次提交完整 SDP，不支持 Trickle ICE；候选未收集完不能提交半成品 Offer。
      if (this.activeSignalingAdapter && pc.iceGatheringState !== 'complete') {
        throw Object.assign(new Error('ICE gathering timed out before non-trickle signaling'), {
          code: ErrorCode.WEBRTC_NEGOTIATION_FAILED,
        });
      }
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
    if (!video || !this.isCurrent(id)) return;
    this.videoClock.start(video, ({ mediaTimeSeconds }) => {
      this.emit('frame', { pts: mediaTimeSeconds * 1000, duration: 0 });
    }, {
      intervalMs: 100,
      isActive: () => this.video === video && this.isCurrent(id) && this.active === 'webrtc',
    });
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
    this.releaseSignalingSession('failed');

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
    const mse = new MseRendererPipeline({
      playerId: `${this.playerId}-fallback`,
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
      mse.setFitMode(this.videoView.fitMode);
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
    const delay = reconnectDelayMs(this.playerId, baseDelay, this.reconnectAttempts);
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
    const reports = await pc.getStats().catch(() => null);
    if (!reports || pc !== this.pc || !this.isCurrent(id) || this.active !== 'webrtc') return;
    if (this.source?.receiveAudio) {
      const inbound = inboundAudioStats(reports);
      let negotiatedCodecs: readonly string[] | undefined;
      try {
        negotiatedCodecs = negotiatedAudioCodecs(pc);
      } catch { /* Older browsers may expose only RTP statistics. */ }
      this.stats.webRtcAudio = { negotiatedCodecs, ...inbound };
    }
    reports.forEach((report) => {
      if (report.type !== 'inbound-rtp' || (report.kind ?? report.mediaType) !== 'video') return;
      const codec = reports.get(report.codecId)?.mimeType;
      if (codec && /^video\/(rtx|red|ulpfec|flexfec-03)$/i.test(codec)) return;
      this.stats.media = {
        videoCodec: codec?.replace(/^video\//i, ''),
        width: report.frameWidth, height: report.frameHeight,
        videoDecoder: report.decoderImplementation, framesDecoded: report.framesDecoded,
        videoPacketsLost: report.packetsLost,
        videoJitterMs: typeof report.jitter === 'number' ? report.jitter * 1000 : undefined,
        audioCodec: this.stats.webRtcAudio?.codec,
        audioChannels: this.stats.webRtcAudio?.channels,
        audioPath: this.audio.currentPath,
      };
      if (typeof report.framesPerSecond === 'number') this.stats.fps = report.framesPerSecond;
      if (typeof report.framesDropped === 'number') this.stats.dropped = report.framesDropped;
    });
  }

  private closePeerConnection(): void {
    this.stats.webRtcAudio = undefined;
    this.stats.media = undefined;
    // 所有故障、回退和销毁路径统一失效旧控制句柄，不能把旧请求带到新 PeerConnection。
    const control = this.control;
    const pc = this.pc;
    this.control = null;
    this.pc = null;
    if (pc) {
      pc.ontrack = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      pc.ondatachannel = null;
    }
    // 先分离旧引用再发通知；平台可能在通知回调里重连，后续只能清理捕获到的旧对象。
    if (control) this.emit('controlChange', { control: null });
    control?.dispose();
    try { pc?.close(); } catch { /* 忽略 */ }
  }

  private clearVideoStream(): void {
    if (!this.video) return;
    try { this.video.pause(); } catch { /* 忽略 */ }
    if (this.video.srcObject) this.video.srcObject = null;
    for (const track of this.remoteStream?.getTracks() ?? []) track.onended = null;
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
    this.videoClock.stop();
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
    const jitter = jitterMs(this.playerId, 200);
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
      if (this.activeSignalingAdapter) {
        // 自定义适配器负责业务 API/MQTT 往返；本管线只等待 Answer 并设置到 PeerConnection。
        const result = await negotiateWebRtc(this.activeSignalingAdapter, offerSdp, controller.signal);
        if (this.signalingSessionId && this.signalingSessionId !== result.sessionId) {
          this.releaseSignalingSession('replaced');
        }
        this.signalingSessionId = result.sessionId ?? null;
        return { type: 'answer', sdp: result.answerSdp };
      }
      return await requestZlmAnswer(this.playerId, source, offerSdp, controller.signal);
    } finally {
      window.clearTimeout(timeout);
      if (this.signalingController === controller) this.signalingController = null;
    }
  }

  private abortSignaling(): void {
    this.signalingController?.abort();
    this.signalingController = null;
  }

  private releaseSignalingSession(reason: WebRtcReleaseReason): void {
    const sessionId = this.signalingSessionId;
    this.signalingSessionId = null;
    // 先清空本地 ID，保证重复 unload/dispose 不会重复发送同一会话的释放通知。
    releaseWebRtcSession(this.activeSignalingAdapter, sessionId ?? undefined, reason);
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
  playerId: string,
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
    const err = new SignalingError(`Signaling request failed (${playerId}): ${errorMessage(error)}`);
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
