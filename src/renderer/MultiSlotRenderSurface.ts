import { MultiSlotRenderer } from './MultiSlotRenderer';
import { MultiSlotRendererProxy } from './MultiSlotRendererProxy';
import type { RenderProfile, SlotId, SlotRect, VideoFitMode } from '../core/wall-types';
import type { VideoConfig } from '../shared/media';

export interface MultiSlotRenderSurface {
  readonly backend: 'main-thread' | 'offscreen-worker';
  resize(size: { width: number; height: number }): void;
  setLayout(layout: Map<SlotId, SlotRect>): void;
  setBorderRadius(radius: number): void;
  setFitMode(mode: VideoFitMode): void;
  setFocusedSlot(slotId?: SlotId): void;
  setSlotRenderPolicy(slotId: SlotId, policy: { profile?: RenderProfile; priority?: number }): void;
  setVideoConfig(slotId: SlotId, config: VideoConfig): void;
  submitFrame(slotId: SlotId, frame: VideoFrame): void;
  removeSlot(slotId: SlotId): void;
  loseContextForTesting(): boolean;
  dispose(): void;
}

/**
 * Prefer an OffscreenCanvas worker so texture uploads and draw submission do
 * not contend with the UI thread. Older browsers retain the same one-context
 * renderer on the main thread.
 */
export function createMultiSlotRenderSurface(
  canvas: HTMLCanvasElement,
  fitMode: VideoFitMode = 'contain',
): MultiSlotRenderSurface {
  if (supportsOffscreenRenderer(canvas)) return new MultiSlotRendererProxy(canvas, fitMode);
  return new MultiSlotRenderer(canvas, fitMode);
}

function supportsOffscreenRenderer(canvas: HTMLCanvasElement): boolean {
  return typeof Worker !== 'undefined'
    && typeof OffscreenCanvas !== 'undefined'
    && typeof canvas.transferControlToOffscreen === 'function';
}
