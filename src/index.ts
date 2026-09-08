export { MonitorWall } from './core/MonitorWall';
export { MonitorSlot } from './core/MonitorSlot';
export type { MonitorWallOptions } from './core/MonitorWall';
export type { SlotOptions } from './core/MonitorSlot';
export type { DecoderAssetOptions } from './shared/protocol';
export type { SlotRect, VideoFitMode } from './core/wall-types';
export type { SourceOptions, SourceProtocol } from './shared/protocol';
export type { DecoderBackend, DecoderMode } from './decoder/IDecoder';
export type { DecoderStats, SlotStats, TransportStats } from './shared/stats';

// Consumers may import the stylesheet explicitly when their bundler does not
// process CSS side effects from the JavaScript entry.
import './ui/styles/wall.css';
