export interface VideoFrameClockTick {
  mediaTimeSeconds: number;
  now: number;
  expectedDisplayTime?: number;
}

export interface VideoFrameClockOptions {
  intervalMs?: number;
  isActive?: () => boolean;
}

/**
 * HTMLVideoElement 的统一显示帧时钟。优先使用 requestVideoFrameCallback，
 * 老浏览器回退到 currentTime 轮询。
 */
export class VideoFrameClock {
  private video: HTMLVideoElement | null = null;
  private callbackId: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastMediaTime = -1;

  start(
    video: HTMLVideoElement,
    onTick: (tick: VideoFrameClockTick) => void,
    options: VideoFrameClockOptions = {},
  ): void {
    if (this.video === video && (this.callbackId !== null || this.timer !== null)) return;
    this.stop();
    this.video = video;
    const isActive = options.isActive ?? (() => true);

    if (typeof video.requestVideoFrameCallback === 'function') {
      const tick: VideoFrameRequestCallback = (now, metadata) => {
        this.callbackId = null;
        if (this.video !== video || !isActive()) return;
        onTick({
          mediaTimeSeconds: metadata.mediaTime,
          now,
          expectedDisplayTime: metadata.expectedDisplayTime,
        });
        this.callbackId = video.requestVideoFrameCallback(tick);
      };
      this.callbackId = video.requestVideoFrameCallback(tick);
      return;
    }

    this.timer = setInterval(() => {
      if (this.video !== video || !isActive()) return;
      const mediaTimeSeconds = video.currentTime;
      if (!Number.isFinite(mediaTimeSeconds) || mediaTimeSeconds === this.lastMediaTime) return;
      this.lastMediaTime = mediaTimeSeconds;
      onTick({ mediaTimeSeconds, now: performance.now() });
    }, options.intervalMs ?? 50);
  }

  stop(): void {
    if (this.callbackId !== null && this.video
      && typeof this.video.cancelVideoFrameCallback === 'function') {
      this.video.cancelVideoFrameCallback(this.callbackId);
    }
    if (this.timer !== null) clearInterval(this.timer);
    this.video = null;
    this.callbackId = null;
    this.timer = null;
    this.lastMediaTime = -1;
  }
}
