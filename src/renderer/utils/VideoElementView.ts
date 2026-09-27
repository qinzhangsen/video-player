import type { RenderStatus } from '../types';
import { placeholderColor } from './pipeline-utils';

export type VideoFitMode = 'contain' | 'stretch';

/** 统一管理渲染管线对 HTMLVideoElement 的尺寸、object-fit 和占位背景。 */
export class VideoElementView {
  private video: HTMLVideoElement | null = null;
  private mode: VideoFitMode = 'contain';
  private placeholderFill: string | null = null;

  get element(): HTMLVideoElement | null { return this.video; }
  get fitMode(): VideoFitMode { return this.mode; }

  attach(video: HTMLVideoElement): void {
    this.video = video;
    this.placeholderFill = null;
    this.refresh();
  }

  detach(): void {
    this.video = null;
    this.placeholderFill = null;
  }

  resize(size: { w: number; h: number }): void {
    if (!this.video) return;
    this.video.style.width = `${size.w}px`;
    this.video.style.height = `${size.h}px`;
    this.refresh();
  }

  setFitMode(mode: VideoFitMode): void {
    this.mode = mode;
    this.refresh();
  }

  renderPlaceholder(status: RenderStatus): void {
    if (!this.video) return;
    const fill = placeholderColor(status);
    if (fill === this.placeholderFill) return;
    this.placeholderFill = fill;
    this.video.style.background = fill;
  }

  refresh(): void {
    if (!this.video) return;
    this.video.style.objectFit = this.mode === 'stretch' ? 'fill' : 'contain';
  }
}
