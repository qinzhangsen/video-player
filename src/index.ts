export { MonitorWall } from './core/MonitorWall';
export { MonitorSlot } from './core/MonitorSlot';
export { WallLayoutEngine } from './core/WallLayoutEngine';
export type { MonitorWallOptions, WallEvents } from './core/MonitorWall';
export type { SlotOptions } from './core/MonitorSlot';
export type {
  DecoderAssetOptions,
  GridAutoFlow,
  RenderProfile,
  SlotAlarm,
  SlotId,
  SlotOverlayState,
  SlotRect,
  SlotStatus,
  VideoFitMode,
  WallChannel,
  WallLayoutOptions,
} from './core/wall-types';
export type { SourceOptions, SourceProtocol } from './shared/protocol';
export type { DecoderBackend, DecoderMode } from './decoder/IDecoder';
export type { DecoderStats, SlotStats, TransportStats } from './shared/stats';

// Consumers may import the stylesheet explicitly when their bundler does not
// process CSS side effects from the JavaScript entry.
import './ui/styles/wall.css';
