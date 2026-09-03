import type { RenderProfile, SlotId, SlotRect, VideoFitMode } from '../core/wall-types';
import type { VideoConfig } from '../shared/media';

/** Messages crossing the main thread / shared wall renderer Worker boundary. */
export type MultiSlotRenderWorkerInbound =
  | { type: 'init'; canvas: OffscreenCanvas; fitMode: VideoFitMode }
  | { type: 'resize'; width: number; height: number; pixelRatio: number }
  | { type: 'setLayout'; layout: Array<[SlotId, SlotRect]> }
  | { type: 'setBorderRadius'; radius: number }
  | { type: 'setFitMode'; mode: VideoFitMode }
  | { type: 'setFocusedSlot'; slotId?: SlotId }
  | { type: 'setSlotRenderPolicy'; slotId: SlotId; profile?: RenderProfile; priority?: number }
  | { type: 'setVideoConfig'; slotId: SlotId; config: VideoConfig }
  | { type: 'submitFrame'; slotId: SlotId; frame: VideoFrame }
  | { type: 'removeSlot'; slotId: SlotId }
  | { type: 'debugLoseContext' }
  | { type: 'dispose' };

export type MultiSlotRenderWorkerOutbound =
  | { type: 'error'; message: string }
  | { type: 'frameConsumed'; slotId: SlotId }
  | { type: 'disposed' };
