/**
 * WebSocket 裸 H.264/H.265 Annex-B → JMuxer → fMP4 → MSE。
 *
 * WebSocket message 不是编码帧边界，因此始终让 JMuxer 保留最后一个未完成 NALU/AU，
 * 等后续 Annex-B 起始码到达后再提交，避免把分片误当作完整帧。
 */
import JMuxer from 'jmuxer';
import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '../shared/media';
import { ErrorCode, classifyError } from '../shared/error-code';
import type { DecoderAssetOptions, SourceOptions } from '../shared/protocol';
import type { AudioEngine } from '../audio/AudioEngine';
import { DecoderWorkerClient } from '../core/DecoderWorkerClient';
import { DecoderAudioBridge } from './utils/DecoderAudioBridge';
import {
  type RenderPipeline,
  type RenderPipelineStats,
  type RenderStatus,
  type RenderTarget,
  RenderPipelineEmitter,
} from './types';
import { VideoElementView } from './utils/VideoElementView';
import { VideoFrameClock } from './utils/VideoFrameClock';

const MAX_PRE_READY_BYTES = 16 * 1024 * 1024;
const DEFAULT_FRAME_RATE = 25;

export class JMuxerRawMseRendererPipeline extends RenderPipelineEmitter implements RenderPipeline {
  readonly backend = 'mse' as const;

  private video: HTMLVideoElement | null = null;
  private jmuxer: JMuxer | null = null;
  private ready = false;
  private disposed = false;
  private attached = false;
  private failed = false;
  private state: RenderStatus = 'idle';
  private readonly videoView = new VideoElementView();
  private readonly videoClock = new VideoFrameClock();
  private queued: Uint8Array[] = [];
  private queuedBytes = 0;
  private frameCount = 0;
  private fpsWindowStart = 0;
  private stats: RenderPipelineStats = { backend: 'mse', fps: 0, dropped: 0 };

  private readonly onVideoError = (): void => {
    if (this.failed) return;
    const mediaError = this.video?.error;
    this.emitPipelineError('The browser rejected the JMuxer fMP4 stream', true, {
      mediaErrorCode: mediaError?.code,
      mediaErrorMessage: mediaError?.message,
      codec: this.source.protocol === 'ws-h265' ? 'H265' : 'H264',
      queuedChunks: this.queued.length,
      queuedBytes: this.queuedBytes,
    });
  };

  private decoder: DecoderWorkerClient | null = null;
  private readonly audioBridge: DecoderAudioBridge;
  private videoOriginMs = 0;
  private lastAudioPts = 0;
  private readonly suspendAudio = (): void => {
    if (this.decoder) this.audio.suspendMediaClock();
  };

  constructor(
    private readonly source: SourceOptions,
    private readonly playerId: string,
    private readonly audio: AudioEngine,
    assets: DecoderAssetOptions,
  ) {
    super();
    this.audioBridge = new DecoderAudioBridge(audio, () => this.decoder, assets);
  }

  attach(target: RenderTarget): void {
    if (this.disposed) throw new Error('JMuxerRawMseRendererPipeline: disposed');
    if (this.attached) throw new Error('JMuxerRawMseRendererPipeline: already attached');
    if (target.kind !== 'video') {
      throw new Error('JMuxerRawMseRendererPipeline only supports target.kind === "video"');
    }
    if (typeof MediaSource === 'undefined') {
      throw new Error('MediaSource is unavailable');
    }

    this.video = target.video;
    this.videoView.attach(this.video);
    this.video.muted = true;
    this.video.autoplay = true;
    this.video.playsInline = true;
    this.video.controls = false;
    this.video.disablePictureInPicture = true;
    this.video.addEventListener('waiting', this.suspendAudio);
    this.video.addEventListener('pause', this.suspendAudio);
    this.video.addEventListener('seeking', this.suspendAudio);
    this.video.addEventListener('error', this.onVideoError);
    this.setState('buffering');

    this.createMuxer();
    this.attached = true;
    this.startFrameObserver();
  }

  /** 浏览器 MediaError 或 SourceBuffer fatal 后重建整条 MSE 链路。 */
  recover(): void {
    if (!this.failed || this.disposed || !this.attached || !this.video) return;
    this.stopFrameObserver();
    this.video.removeEventListener('error', this.onVideoError);
    try { this.jmuxer?.destroy(); } catch { /* MSE may already be closed */ }
    this.jmuxer = null;
    this.ready = false;
    this.queued = [];
    this.queuedBytes = 0;
    try { this.video.pause(); } catch { /* ignore teardown races */ }
    this.video.removeAttribute('src');
    try { this.video.load(); } catch { /* ignore teardown races */ }
    this.failed = false;
    // 重建后的 MSE 时间从零开始，传输侧音频时间仍在继续。
    this.videoOriginMs = -this.lastAudioPts;
    this.video.addEventListener('error', this.onVideoError);
    this.setState('buffering');
    this.createMuxer();
    this.startFrameObserver();
  }

  detach(): void {
    if (!this.attached) return;
    this.resetRawAudio();
    this.video?.removeEventListener('waiting', this.suspendAudio);
    this.video?.removeEventListener('pause', this.suspendAudio);
    this.video?.removeEventListener('seeking', this.suspendAudio);
    this.stopFrameObserver();
    if (this.video) this.video.removeEventListener('error', this.onVideoError);
    try { this.jmuxer?.destroy(); } catch { /* MSE may already be closed */ }
    this.jmuxer = null;
    if (this.video) {
      try { this.video.pause(); } catch { /* ignore teardown races */ }
      this.video.removeAttribute('src');
      try { this.video.load(); } catch { /* ignore teardown races */ }
    }
    this.video = null;
    this.videoView.detach();
    this.queued = [];
    this.queuedBytes = 0;
    this.ready = false;
    this.failed = false;
    this.state = 'idle';
    this.attached = false;
  }

  dispose(): void {
    if (this.disposed) return;
    this.detach();
    this.audioBridge.dispose();
    this.disposed = true;
    this.removeAllListeners();
  }

  feedRawVideoData(data: Uint8Array): void {
    if (this.disposed || this.failed || data.byteLength === 0) return;
    if (!this.ready || !this.jmuxer) {
      // data 来自 Worker transferable，后续不会被其他代码修改，可直接暂存以避免再次复制。
      this.queued.push(data);
      this.queuedBytes += data.byteLength;
      while (this.queuedBytes > MAX_PRE_READY_BYTES && this.queued.length > 1) {
        const dropped = this.queued.shift()!;
        this.queuedBytes -= dropped.byteLength;
        this.stats.dropped += 1;
      }
      return;
    }
    this.feedJmuxer(data);
  }

  // 裸视频由 feedRawVideoData 统一输入。
  feedVideoConfig(_config: VideoConfig): void {}
  feedVideoPacket(_packet: VideoPacket): void {}

  resetRawAudio(): void {
    this.audioBridge.reset();
    this.decoder?.terminate();
    this.decoder = null;
    this.audio.suspendMediaClock();
    this.audio.setPath('disabled');
    this.videoOriginMs = (this.video?.currentTime ?? 0) * 1000;
    this.lastAudioPts = 0;
  }

  feedAudioConfig(config: AudioConfig): void {
    if (this.disposed || !this.attached || this.failed) return;
    this.decoder ??= new DecoderWorkerClient(this.playerId, {
      onAudio: (frame) => this.audio.enqueue(frame),
      onError: (error) => this.emitPipelineError(error.message, false, error),
    });
    void this.audioBridge.configure(config).catch((error) => {
      if (!this.disposed) this.emitPipelineError(String(error), false, error);
    });
  }

  feedAudioPacket(packet: AudioPacket): void {
    if (!this.decoder || this.failed) return;
    this.lastAudioPts = packet.pts;
    this.audioBridge.enqueue(packet);
  }

  resize(size: { w: number; h: number }): void {
    if (!this.video) return;
    this.videoView.resize({ w: Math.max(1, size.w), h: Math.max(1, size.h) });
  }

  setFitMode(mode: 'contain' | 'stretch'): void {
    this.videoView.setFitMode(mode);
  }

  renderPlaceholder(status: RenderStatus): void {
    this.videoView.renderPlaceholder(status);
  }

  getStats(): RenderPipelineStats {
    return { ...this.stats };
  }

  private createMuxer(): void {
    if (!this.video) return;
    try {
      this.jmuxer = new JMuxer({
        node: this.video,
        mode: 'video',
        videoCodec: this.source.protocol === 'ws-h265' ? 'H265' : 'H264',
        fps: validFrameRate(this.source.frameRate) ? this.source.frameRate : DEFAULT_FRAME_RATE,
        live: true,
        flushingTime: 0,
        maxDelay: 250,
        clearBuffer: true,
        readFpsFromTrack: !validFrameRate(this.source.frameRate),
        onReady: () => {
          if (this.disposed || this.failed) return;
          this.ready = true;
          this.emit('configured', { backend: 'mse' });
          this.flushQueued();
          const play = this.video?.play();
          if (play) void play.catch(() => { /* autoplay may require a gesture */ });
        },
        onUnsupportedCodec: (codec) => {
          this.emitPipelineError(`MSE does not support JMuxer codec ${codec}`, true, { codec });
        },
        onError: (error) => {
          this.emitPipelineError('JMuxer failed to append an fMP4 segment', true, error);
        },
      });
    } catch (error) {
      this.emitPipelineError(
        error instanceof Error ? error.message : String(error), true, error,
      );
    }
  }

  private flushQueued(): void {
    if (!this.ready || !this.jmuxer) return;
    const queued = this.queued;
    this.queued = [];
    this.queuedBytes = 0;
    for (const data of queued) this.feedJmuxer(data);
  }

  private feedJmuxer(data: Uint8Array): void {
    try {
      this.jmuxer?.feed({
        video: data,
        // WebSocket message 边界不等于 AU/NALU 边界，必须由 JMuxer 跨 chunk 拼接。
        isLastVideoFrameComplete: false,
      });
    } catch (error) {
      this.emitPipelineError(
        error instanceof Error ? error.message : String(error),
        true,
        error,
      );
    }
  }

  private startFrameObserver(): void {
    const video = this.video;
    if (!video) return;
    this.fpsWindowStart = performance.now();
    this.videoClock.start(video, ({ mediaTimeSeconds, now }) => {
      this.observeFrame(mediaTimeSeconds * 1000, now);
    }, { isActive: () => this.video === video && !this.disposed });
  }

  private stopFrameObserver(): void {
    this.videoClock.stop();
  }

  private observeFrame(pts: number, now: number): void {
    if (this.decoder && this.video && !this.video.paused && !this.video.seeking) {
      this.audio.setVideoClock(Math.max(0, pts - this.videoOriginMs), this.video.playbackRate);
    }
    this.frameCount += 1;
    const elapsed = now - this.fpsWindowStart;
    if (elapsed >= 1000) {
      this.stats.fps = this.frameCount * 1000 / elapsed;
      this.frameCount = 0;
      this.fpsWindowStart = now;
    }
    this.setState('playing');
    this.emit('frame', { pts, duration: 0 });
  }

  private setState(status: RenderStatus): void {
    if (this.state === status) return;
    this.state = status;
    this.emit('state', { status });
  }

  private emitPipelineError(message: string, fatal: boolean, detail?: unknown): void {
    if (fatal && this.failed) return;
    const code = ErrorCode.WS_FLV_DECODE_ERROR;
    const severity = classifyError(code);
    if (fatal) {
      this.suspendAudio();
      this.failed = true;
      this.state = 'error';
      this.queued = [];
      this.queuedBytes = 0;
      this.emit('state', { status: 'error', error: { code, severity, message, detail } });
    }
    this.emit('error', { code, severity, fatal, message, detail });
  }
}

function validFrameRate(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 240;
}
