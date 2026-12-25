import { AudioEngine } from '../audio/AudioEngine';
import { WebRtcRendererPipeline } from '../renderer/WebRtcRendererPipeline';
import type { WebRtcReleaseReason, WebRtcSignalingAdapter } from '../renderer/WebRtcSignalingAdapter';
import type { RenderPipelineEvents, RenderPipelineStats } from '../renderer/types';
import { ErrorCode } from '../shared/error-code';
import type { SourceOptions } from '../shared/protocol';
import { TypedEventEmitter } from '../shared/TypedEventEmitter';
import type { PlayerContainer } from '../ui/PlayerContainer';
import type { WebRtcControl, WebRtcDataChannelControlOptions } from '../renderer/WebRtcControlChannel';

export interface PlayerCandidateOptions {
  /** 管理端提前通过业务接口取得的 STUN/TURN 配置。 */
  iceServers?: SourceOptions['iceServers'];
  /** 由管理端闭包完成 HTTP/MQTT 业务信令，播放器只提供 Offer 并消费 Answer。 */
  signaling: WebRtcSignalingAdapter;
  /** 分屏移除/换设备时可用同一个 AbortController 撤销整次候选尝试。 */
  signal?: AbortSignal;
  receiveAudio?: boolean;
  preferredAudioCodec?: SourceOptions['preferredAudioCodec'];
  /** 设备侧 H.265 协商要求；只有浏览器声明支持时才可使用。 */
  preferredCodec?: 'h264' | 'h265';
  /** 仅用于统计标识，不会发起对该地址的请求。 */
  sourceUrl?: string;
  playback?: SourceOptions['playback'];
  signalingTimeoutMs?: number;
  firstFrameTimeoutMs?: number;
  /** 包含 ICE 收集、业务信令和出帧确认的总时限，默认 30 秒。 */
  readyTimeoutMs?: number;
  /** 已出帧后允许的最长无新帧时间，默认 5 秒；暂停期间不检测。 */
  frameTimeoutMs?: number;
  /** 至少呈现多少个不同时间戳的视频帧才允许切换，默认 2。 */
  readyFrameCount?: number;
  /** 通用 DataChannel 配置；管理平台通过控制句柄自行发送业务命令。 */
  dataChannelControl?: WebRtcDataChannelControlOptions;
}

export interface PlayerCandidateCommitOptions {
  /**
   * 默认 false：提交后关闭浏览器 MSE 连接，回退需重新缓冲。
   * true：保留 MSE 会话并软暂停主视频；资源占用由管线控制，不保证实时无等待回切。
   * 两种模式均不负责停止平台/设备的共享 RTSP 流。
   */
  keepPrimaryPlaying?: boolean;
}

interface PlayerCandidateDependencies {
  playerId: string;
  container: PlayerContainer;
  fitMode: 'contain' | 'stretch';
  volume: number;
}

type CandidateEvents = Pick<RenderPipelineEvents, 'state' | 'frame' | 'streamEnd' | 'controlChange'> & {
  stats: RenderPipelineStats;
};

/**
 * 一次候选尝试只拥有一个 PeerConnection 和一个 video。
 * 不包含设备 API、共享流计数或跨 Player 调度；销毁可重复调用。
 */
export class PlayerCandidate extends TypedEventEmitter<CandidateEvents> {
  readonly source: SourceOptions;
  readonly video: HTMLVideoElement;
  failure: { code: ErrorCode; message: string } | null = null;
  private readonly audio: AudioEngine;
  private readonly pipeline: WebRtcRendererPipeline;
  private readonly readyPromise: Promise<void>;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private paused = false;
  private frameCount = 0;
  private lastFrameAt = 0;
  private lastPts: number | null = null;
  private ready = false;

  constructor(
    readonly id: string,
    private readonly options: PlayerCandidateOptions,
    private readonly dependencies: PlayerCandidateDependencies,
  ) {
    super('candidate');
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.video = document.createElement('video');
    // 候选尚未提交时必须静音，防止双路音频叠加并满足浏览器后台自动播放限制。
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.disablePictureInPicture = true;
    this.audio = new AudioEngine({ muted: true, volume: dependencies.volume, mode: 'native' });
    this.pipeline = new WebRtcRendererPipeline({
      playerId: dependencies.playerId + '-candidate',
      audio: this.audio,
    });
    this.pipeline.setSignalingAdapter(options.signaling);
    this.source = {
      protocol: 'webrtc',
      url: options.sourceUrl ?? 'injected://signaling',
      playback: options.playback,
      iceServers: options.iceServers,
      receiveAudio: options.receiveAudio ?? false,
      preferredAudioCodec: options.preferredAudioCodec,
      preferredCodec: options.preferredCodec,
      signalingTimeoutMs: options.signalingTimeoutMs,
      firstFrameTimeoutMs: options.firstFrameTimeoutMs,
      // 重试由管理端重新排队，避免 25 个窗口在同一时间各自重连形成协商风暴。
      autoReconnect: false,
      maxIceRestartAttempts: 0,
      dataChannelControl: options.dataChannelControl,
    };
    this.pipeline.on('frame', (frame) => {
      // 相同 PTS 可能由 loadeddata、playing 等通知重复观测，不应重复计入稳定帧数。
      if (this.disposed || this.failure || this.paused || frame.pts === this.lastPts) return;
      this.lastPts = frame.pts;
      this.lastFrameAt = performance.now();
      this.frameCount++;
      if (!this.ready && this.frameCount >= (options.readyFrameCount ?? 2)) {
        this.ready = true;
        this.clearReadyTimer();
        this.readyResolve?.();
        this.readyResolve = null;
        this.readyReject = null;
      }
      this.emit('frame', frame);
    });
    this.pipeline.on('state', (event) => {
      if (event.status === 'error') {
        this.fail(event.error?.code ?? ErrorCode.WEBRTC_NEGOTIATION_FAILED,
          event.error?.message ?? 'WebRTC candidate failed');
      } else {
        this.emit('state', event);
      }
    });
    this.pipeline.on('streamEnd', (event) => {
      if (!this.ready) {
        this.fail(ErrorCode.WEBRTC_TRACK_TIMEOUT, 'WebRTC track ended before candidate became ready');
      } else {
        // 自然结束交给管理端处理，不能自动回退并重播旧的 RTSP 回放。
        this.paused = true;
        this.emit('streamEnd', event);
      }
    });
    this.pipeline.on('controlChange', (event) => this.emit('controlChange', event));
  }

  /** 先安装 Player 的监听和 Promise 等待，再启动，避免同步能力错误丢失。 */
  start(): void {
    this.dependencies.container.setCandidateVideoElement(this.video);
    this.pipeline.attach({ kind: 'video', video: this.video });
    this.pipeline.setFitMode(this.dependencies.fitMode);
    // 总时限覆盖 ICE 收集、业务应答和媒体首帧，避免信令 API 不响应时无限挂起队列。
    this.readyTimer = setTimeout(() => {
      this.fail(ErrorCode.WEBRTC_FIRST_FRAME_TIMEOUT, 'WebRTC candidate readiness timed out');
    }, this.options.readyTimeoutMs ?? 30_000);
    // 建连成功后持续监测帧是否停止；暂停时不判定为断流。
    this.frameTimer = setInterval(() => {
      if (!this.paused && this.lastFrameAt > 0
        && performance.now() - this.lastFrameAt > (this.options.frameTimeoutMs ?? 5_000)) {
        this.fail(ErrorCode.WEBRTC_TRACK_TIMEOUT, 'WebRTC candidate stopped producing frames');
      }
    }, 1_000);
    this.statsTimer = setInterval(() => this.emit('stats', this.pipeline.getStats()), 1_000);
    if (this.options.signal?.aborted) {
      this.fail(ErrorCode.WEBRTC_SIGNALING_FAILED, 'WebRTC candidate was cancelled');
      return;
    }
    this.options.signal?.addEventListener('abort', this.abortHandler, { once: true });
    this.pipeline.load(this.source);
  }

  waitUntilReady(): Promise<void> { return this.readyPromise; }

  /** ready 之后仍检查帧的新鲜度，避免排队期间冻结的候选被提交。 */
  canCommit(): boolean {
    return this.ready && !this.disposed && !this.failure && !this.paused
      && performance.now() - this.lastFrameAt <= (this.options.frameTimeoutMs ?? 5_000)
      && this.video.readyState >= 2 && this.video.videoWidth > 0;
  }

  getStats(): RenderPipelineStats { return this.pipeline.getStats(); }
  setFitMode(mode: 'contain' | 'stretch'): void { this.pipeline.setFitMode(mode); }

  /** 返回候选 WebRTC 的通用控制句柄。 */
  getControl(): WebRtcControl | null { return this.pipeline.getControl?.() ?? null; }

  setAudioState(muted: boolean, volume: number): void {
    this.audio.setMuted(muted);
    this.audio.setVolume(volume);
  }

  async resume(): Promise<void> {
    if (this.disposed) return;
    try {
      await this.video.play();
    } catch (error) {
      this.fail(ErrorCode.WEBRTC_CONNECTION_FAILED,
        `Unable to resume WebRTC video: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (this.disposed) return;
    this.paused = false;
    this.lastFrameAt = performance.now(); // 暂停耗时不能被算成断流。
  }

  pause(): void {
    this.paused = true;
    this.video.pause();
  }

  dispose(reason: WebRtcReleaseReason = 'stopped'): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearReadyTimer();
    if (this.frameTimer !== null) clearInterval(this.frameTimer);
    if (this.statsTimer !== null) clearInterval(this.statsTimer);
    this.options.signal?.removeEventListener('abort', this.abortHandler);
    this.rejectReady(new Error('WebRTC candidate cancelled'));
    this.removeAllListeners();
    // 管线关闭 PeerConnection 并按原因通知可选的业务释放回调；该回调不替代服务端超时清理。
    this.pipeline.dispose(reason);
    this.audio.close();
    this.dependencies.container.setCandidateVideoElement(null);
  }

  private fail(code: ErrorCode, message: string): void {
    if (this.disposed || this.failure) return;
    this.failure = { code, message };
    this.rejectReady(Object.assign(new Error(message), { code }));
    this.emit('state', { status: 'error', error: { code, message, severity: 'recoverable' } });
  }

  private readonly abortHandler = (): void => {
    this.fail(ErrorCode.WEBRTC_SIGNALING_FAILED, 'WebRTC candidate was cancelled');
  };

  private rejectReady(error: Error): void {
    this.readyReject?.(error);
    this.readyResolve = null;
    this.readyReject = null;
  }

  private clearReadyTimer(): void {
    if (this.readyTimer !== null) clearTimeout(this.readyTimer);
    this.readyTimer = null;
  }
}
