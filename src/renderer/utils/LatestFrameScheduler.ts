/**
 * 只绘制最新解码帧。主线程忙或页面隐藏时主动关闭旧 VideoFrame，
 * 防止解码回调持续堆积 GPU/共享内存资源。
 */
export class LatestFrameScheduler {
  private pending: VideoFrame | null = null;
  private frameRequest: number | null = null;
  private rendering = false;
  private disposed = false;
  private hidden = typeof document !== 'undefined' && document.hidden;

  constructor(
    private readonly render: (frame: VideoFrame) => Promise<void> | void,
    private readonly onDrop: () => void,
    private readonly onRenderError: (error: unknown) => void,
  ) {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  enqueue(frame: VideoFrame): void {
    if (this.disposed || this.hidden) {
      frame.close();
      this.onDrop();
      return;
    }
    if (this.pending) {
      this.pending.close();
      this.onDrop();
    }
    this.pending = frame;
    this.schedule();
  }

  clear(): void {
    if (this.frameRequest !== null) cancelAnimationFrame(this.frameRequest);
    this.frameRequest = null;
    if (this.pending) this.pending.close();
    this.pending = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  private schedule(): void {
    if (this.frameRequest !== null || this.rendering || !this.pending || this.hidden) return;
    this.frameRequest = requestAnimationFrame(() => {
      this.frameRequest = null;
      void this.renderLatest();
    });
  }

  private async renderLatest(): Promise<void> {
    const frame = this.pending;
    this.pending = null;
    if (!frame || this.disposed || this.hidden) {
      frame?.close();
      return;
    }
    this.rendering = true;
    try {
      await this.render(frame);
    } catch (error) {
      this.onDrop();
      this.onRenderError(error);
    } finally {
      frame.close();
      this.rendering = false;
      this.schedule();
    }
  }

  private readonly onVisibilityChange = (): void => {
    this.hidden = document.hidden;
    if (this.hidden) this.clear();
    else this.schedule();
  };
}
