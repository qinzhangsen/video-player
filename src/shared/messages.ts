/**
 * Cross-thread message protocol.
 * All postMessage data passed between main thread and Workers MUST be typed here.
 */
// 所有跨线程字段集中定义，避免两端字段变化产生静默协议不兼容。

import type { VideoConfig, VideoPacket, AudioConfig, AudioPacket } from './media';
import type { TransportStats } from './stats';
import type { SourceOptions } from './protocol';
import type { DecoderMode } from '@decoder/IDecoder';

// ---------- Transport Worker (transport.worker.ts) ----------
export type TransportWorkerInbound =
  | { type: 'init'; opts: SourceOptions }
  | { type: 'reset' }
  | { type: 'close' };

export type TransportWorkerOutbound =
  | { type: 'open' }
  | { type: 'videoConfig'; config: VideoConfig }
  | { type: 'videoPacket'; packet: VideoPacket }
  | { type: 'audioConfig'; config: AudioConfig }
  | { type: 'audioPacket'; packet: AudioPacket }
  | { type: 'stats'; stats: TransportStats }
  | { type: 'error'; code: string; message: string }
  | { type: 'close'; reason: string };

// ---------- Decoder Worker (decoder.worker.ts) ----------
export type DecoderWorkerInbound =
  | { type: 'configure'; config: VideoConfig; slotId: string; mode: DecoderMode }
  | { type: 'decode'; packet: VideoPacket; slotId: string }
  | { type: 'flush'; slotId: string }
  | { type: 'reset'; slotId: string }
  | { type: 'close'; slotId: string };

export type DecoderWorkerOutbound =
  | { type: 'configured'; slotId: string; backend: 'webcodecs-hw' | 'webcodecs-sw' | 'wasm-ffmpeg' }
  | { type: 'frame'; slotId: string; frame: VideoFrame; pts: number; dur: number }
  | { type: 'stats'; slotId: string; fps: number; dropped: number; decodeLatencyMs: number }
  | { type: 'error'; slotId: string; code: string; fatal: boolean; message: string };
