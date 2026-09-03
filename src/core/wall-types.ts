import type { DecoderMode } from '../decoder/IDecoder';
import type { SourceOptions } from '../shared/protocol';
import type { SlotStats } from '../shared/stats';

export type { DecoderAssetOptions } from '../shared/protocol';

export type SlotId = string;
export type SlotStatus = SlotStats['status'];

/** How decoded video is fitted inside its slot rectangle. */
export type VideoFitMode = 'contain' | 'stretch';

/** Preferred texture pool. Auto promotes the focused and higher-priority slots. */
export type RenderProfile = 'auto' | 'high' | 'wall';

export interface WallChannel {
  slotId: SlotId;
  source: SourceOptions;
  title?: string;
  decoderMode?: DecoderMode;
  /** CSS Grid area name used with WallLayoutOptions.gridTemplateAreas. */
  gridArea?: string;
  /** Preferred rendering pool. The high-quality pool has five fixed layers. */
  renderProfile?: RenderProfile;
  /** Higher values take precedence when high-quality layers are scarce. */
  renderPriority?: number;
}

/** A slot's position in CSS pixels. All wall layers consume this same value. */
export interface SlotRect {
  slotId: SlotId;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

export interface SlotAlarm {
  level: 'warning' | 'critical';
  message: string;
}

export interface SlotOverlayState {
  title: string;
  status: SlotStatus;
  selected: boolean;
  muted: boolean;
  alarm?: SlotAlarm;
}

export type GridAutoFlow = 'row' | 'column';

/** Layout options accepted by MonitorWall at construction time. */
export interface WallLayoutOptions {
  /** A convenient columns x rows preset, e.g. "4x3" or "2x2". */
  preset?: string;
  columns?: number;
  rows?: number;
  /** CSS Grid-like track definitions, e.g. "repeat(4, 1fr)" or "1fr 2fr". */
  gridTemplateColumns?: string;
  gridTemplateRows?: string;
  /** CSS Grid template areas, e.g. ['"main ch2"', '"main ch3"']. */
  gridTemplateAreas?: string[];
  gridAutoFlow?: GridAutoFlow;
  gap?: number;
  borderRadius?: number;
}
