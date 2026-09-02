/**
 * Cross-thread message protocol.
 * All postMessage data passed between main thread and Workers MUST be typed here.
 */
// 所有跨线程字段集中定义，避免两端字段变化产生静默协议不兼容。

import type { VideoConfig, VideoPacket, AudioConfig, AudioPacket } from './media';
import type { TransportStats } from './stats';
import type { DecoderAssetOptions, SourceOptions } from './protocol';
import type { DecoderMode } from '../decoder/IDecoder';

// ---------- Transport Worker (transport.worker.ts) ----------
// 共享 Worker 下每条消息都带 slotId，Worker 内部按 slotId 维护多路 transport/demuxer，
// 主线程 Hub 据此把回传消息路由到对应通道。
export type TransportWorkerInbound =
  | { type: 'init'; slotId: string; opts: SourceOptions }
  | { type: 'reset'; slotId: string }
  | { type: 'close'; slotId: string };

export type TransportWorkerOutbound =
  | { type: 'open'; slotId: string }
  | { type: 'videoConfig'; slotId: string; config: VideoConfig }
  | { type: 'videoPacket'; slotId: string; packet: VideoPacket }
  | { type: 'audioConfig'; slotId: string; config: AudioConfig }
  | { type: 'audioPacket'; slotId: string; packet: AudioPacket }
  | { type: 'stats'; slotId: string; stats: TransportStats }
  | { type: 'error'; slotId: string; code: string; message: string }
  | { type: 'close'; slotId: string; reason: string };

// ---------- Decoder Worker (decoder.worker.ts) ----------
export type DecoderWorkerInbound =
  | { type: 'configure'; config: VideoConfig; slotId: string; mode: DecoderMode; assets?: DecoderAssetOptions }
  | { type: 'decode'; packet: VideoPacket; slotId: string }
  | { type: 'flush'; slotId: string }
  | { type: 'reset'; slotId: string }
  | { type: 'close'; slotId: string };

export type DecoderWorkerOutbound =
  | { type: 'configured'; slotId: string; backend: 'webcodecs-hw' | 'webcodecs-sw' | 'wasm-ffmpeg' }
  | { type: 'frame'; slotId: string; frame: VideoFrame; pts: number; dur: number }
  | { type: 'stats'; slotId: string; fps: number; dropped: number; decodeLatencyMs: number }
  | { type: 'error'; slotId: string; code: string; fatal: boolean; message: string };
