import type { VideoFitMode } from '../core/wall-types';

/**
 * Common rendering contract for a decoded VideoFrame.
 *
 * A renderer owns the frame passed to render() and must either consume it or
 * close it. This mirrors the ownership rule used by VideoFrame/WebCodecs.
 */
export interface VideoRenderer {
  resize(size: { w: number; h: number }): void;
  setVideoSize(w: number, h: number): void;
  setFitMode(mode: VideoFitMode): void;
  render(frame: VideoFrame): void;
  renderPlaceholder(message?: string): void;
  dispose(): void;
}
