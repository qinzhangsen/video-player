import type { DecoderMode } from '../decoder/IDecoder';
import type { SourceOptions } from '../shared/protocol';

/** How decoded video is fitted inside its slot rectangle. */
export type VideoFitMode = 'contain' | 'stretch';

/** A slot's position in CSS pixels. */
export interface SlotRect {
  slotId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}
