/**
 * HTMLVideoElement renderer compatible with Jessibuca's WCS video path.
 *
 * Decoded VideoFrame objects cannot be assigned directly to <video>. The
 * browser bridge is MediaStreamTrackGenerator -> MediaStream -> video.srcObject.
 * This API is available in Chromium-based browsers; callers should retain the
 * canvas/WebGL renderer as a fallback for browsers without it.
 */
import type { VideoRenderer } from './VideoRenderer';
import type { VideoFitMode } from '../core/wall-types';

export class VideoElementRenderer implements VideoRenderer {
  private readonly video: HTMLVideoElement;
  private readonly track: MediaStreamTrackGenerator;
  private readonly writer: WritableStreamDefaultWriter<VideoFrame>;
  private readonly stream: MediaStream;
  private pendingFrame: VideoFrame | null = null;
  private writingFrame: VideoFrame | null = null;
  private writing = false;
  private disposed = false;
  private size = { w: 0, h: 0 };
  private fitMode: VideoFitMode;

  constructor(video: HTMLVideoElement, fitMode: VideoFitMode = 'contain') {
    this.fitMode = fitMode;
    const Generator = globalThis.MediaStreamTrackGenerator;
    if (!Generator) {
      throw new Error('HTMLVideoElement rendering requires MediaStreamTrackGenerator (Chromium/WCS)');
    }

    this.video = video;
    this.video.autoplay = true;
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.disablePictureInPicture = true;
    this.video.controls = false;
    this.video.preload = 'auto';

    this.track = new Generator({ kind: 'video' });
    this.stream = new MediaStream([this.track]);
    this.writer = this.track.writable.getWriter();
    this.video.srcObject = this.stream;
    // 定位交给外部布局（单路 absolute 叠加 / 多路 grid 平铺）决定，渲染器不写死 position，
    // 否则多路时每个 video 都会 absolute 到 (0,0) 而互相重叠。
    this.video.style.display = 'block';
    this.video.style.backgroundColor = '#05080c';
  }

  resize(size: { w: number; h: number }): void {
    this.size = { w: Math.max(1, size.w), h: Math.max(1, size.h) };
    // Keep the same sizing semantics as Jessibuca's VideoLoader: the element
    // owns the layout, while object-fit controls letterboxing/cropping.
    this.video.width = Math.floor(this.size.w);
    this.video.height = Math.floor(this.size.h);
    this.video.style.width = `${this.size.w}px`;
    this.video.style.height = `${this.size.h}px`;
    this.setFitMode(this.fitMode);
  }

  setFitMode(mode: VideoFitMode): void {
    this.fitMode = mode;
    this.video.style.objectFit = mode === 'stretch' ? 'fill' : 'contain';
  }

  setVideoSize(w: number, h: number): void {
    // The MediaStream supplies the intrinsic dimensions. These attributes are
    // only a fallback for browsers that delay metadata for generated tracks.
    if (!this.size.w && !this.size.h) {
      this.video.width = w;
      this.video.height = h;
    }
  }

  render(frame: VideoFrame): void {
    if (this.disposed) {
      frame.close();
      return;
    }

    // Keep latency bounded. If the writable stream is busy, replace the old
    // pending frame instead of building an unbounded queue like a VOD player.
    this.pendingFrame?.close();
    this.pendingFrame = frame;
    this.pump();
  }

  renderPlaceholder(message?: string): void {
    if (this.disposed) return;
    this.video.title = message ?? '';
    this.video.setAttribute('aria-label', message ?? '');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingFrame?.close();
    this.pendingFrame = null;
    this.writingFrame?.close();
    this.writingFrame = null;

    this.video.pause();
    this.video.srcObject = null;
    try {
      this.writer.close().catch(() => undefined);
    } catch {
      // The stream may already be closed by the browser.
    }
    this.track.stop();
  }

  private pump(): void {
    if (this.writing || this.disposed || !this.pendingFrame) return;

    const frame = this.pendingFrame;
    this.pendingFrame = null;
    this.writingFrame = frame;
    this.writing = true;

    this.writer.write(frame).then(
      () => {
        // Jessibuca closes the frame after the generator accepts it. Keep the
        // same ownership behavior here so decoded frames do not leak.
        frame.close();
        if (this.writingFrame === frame) this.writingFrame = null;
        this.writing = false;
        void this.video.play().catch(() => {
          // Autoplay may still be blocked by a browser policy. The element is
          // muted, so normal Chromium pages should allow this path.
        });
        this.pump();
      },
      () => {
        frame.close();
        if (this.writingFrame === frame) this.writingFrame = null;
        this.writing = false;
        this.pump();
      },
    );
  }
}

