import { ErrorCode, classifyError, type PipelineError } from '../shared/error-code';
import type { SourceOptions } from '../shared/protocol';
import { RenderPipelineEmitter, type RenderPipeline, type RenderTarget, type RenderStatus } from './types';

/** Plays browser-supported MP4 files directly through an HTMLVideoElement. */
export class NativeMp4RendererPipeline extends RenderPipelineEmitter implements RenderPipeline {
  readonly backend = 'native-mp4' as const;
  readonly ownsTransport = true;

  private video: HTMLVideoElement | null = null;
  private status: RenderStatus = 'idle';
  private disposed = false;
  private readonly onPlaying = (): void => this.setStatus('playing');
  private readonly onWaiting = (): void => {
    if (this.video && !this.video.paused && !this.video.ended) this.setStatus('buffering');
  };
  private readonly onPause = (): void => {
    if (this.video?.currentSrc) this.setStatus('paused');
  };
  private readonly onEnded = (): void => this.setStatus('paused');
  private readonly onError = (): void => {
    const mediaError = this.video?.error;
    const message = mediaError
      ? `MP4 playback failed (media error ${mediaError.code})`
      : 'MP4 playback failed';
    this.setStatus('error', {
      code: ErrorCode.MEDIA_SOURCE_UNSUPPORTED,
      severity: classifyError(ErrorCode.MEDIA_SOURCE_UNSUPPORTED),
      message,
      detail: mediaError,
    });
    this.emit('error', {
      code: ErrorCode.MEDIA_SOURCE_UNSUPPORTED,
      severity: classifyError(ErrorCode.MEDIA_SOURCE_UNSUPPORTED),
      fatal: true,
      message,
      detail: mediaError,
    });
  };

  attach(target: RenderTarget): void {
    if (target.kind !== 'video') throw new Error('Native MP4 playback requires a video element');
    this.video = target.video;
    this.video.preload = 'metadata';
    this.video.playsInline = true;
    this.video.addEventListener('playing', this.onPlaying);
    this.video.addEventListener('waiting', this.onWaiting);
    this.video.addEventListener('pause', this.onPause);
    this.video.addEventListener('ended', this.onEnded);
    this.video.addEventListener('error', this.onError);
  }

  load(source: SourceOptions): void {
    if (source.protocol !== 'mp4') throw new Error(`Native MP4 pipeline cannot load "${source.protocol}"`);
    if (!this.video || this.disposed) throw new Error('Native MP4 pipeline is not available');
    this.unload();
    this.emit('configured', { backend: this.backend });
    this.video.src = source.url;
    this.video.load();
    this.setStatus('connecting');
    void this.video.play().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        this.setStatus('paused');
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const pipelineError = {
        code: ErrorCode.MEDIA_SOURCE_UNSUPPORTED,
        severity: classifyError(ErrorCode.MEDIA_SOURCE_UNSUPPORTED),
        message,
        detail: error,
      };
      this.setStatus('error', pipelineError);
      this.emit('error', {
        ...pipelineError,
        fatal: true,
      });
    });
  }

  pause(): void {
    this.video?.pause();
    this.setStatus('paused');
  }

  async resume(): Promise<void> {
    if (this.video) await this.video.play();
  }

  unload(): void {
    if (!this.video) return;
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.setStatus('idle');
  }

  detach(): void { this.unload(); }
  recover(): void { /* load() replaces the source and recovers the native element. */ }
  feedVideoConfig(): void { throw new Error('Native MP4 playback does not accept demuxed packets'); }
  feedVideoPacket(): void { throw new Error('Native MP4 playback does not accept demuxed packets'); }
  feedAudioConfig(): void { throw new Error('Native MP4 playback does not accept demuxed packets'); }
  feedAudioPacket(): void { throw new Error('Native MP4 playback does not accept demuxed packets'); }
  resize(): void { /* The host video element fills its container. */ }
  setFitMode(mode: 'contain' | 'stretch'): void {
    if (this.video) this.video.style.objectFit = mode === 'stretch' ? 'fill' : 'contain';
  }
  renderPlaceholder(): void { /* The video element retains the Player container background. */ }
  getStats() { return { backend: this.backend, fps: 0, dropped: 0 }; }

  dispose(): void {
    if (this.disposed) return;
    this.unload();
    this.disposed = true;
    if (this.video) {
      this.video.removeEventListener('playing', this.onPlaying);
      this.video.removeEventListener('waiting', this.onWaiting);
      this.video.removeEventListener('pause', this.onPause);
      this.video.removeEventListener('ended', this.onEnded);
      this.video.removeEventListener('error', this.onError);
    }
    this.video = null;
  }

  private setStatus(status: RenderStatus, error?: PipelineError): void {
    if (this.status === status && !error) return;
    this.status = status;
    this.emit('state', { status, error });
  }
}
