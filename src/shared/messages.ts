/**
 * 跨线程消息协议。
 * 主线程与 Worker 之间通过 postMessage 传递的所有数据都必须在此处定义类型。
 */
// 所有跨线程字段集中定义，避免两端字段变化产生静默协议不兼容。

import type { VideoConfig, VideoPacket, AudioConfig, AudioPacket } from './media';
import type { TransportStats } from './stats';
import type { DecoderAssetOptions, SourceOptions } from './protocol';
import type { DecoderMode } from '../decoder/IDecoder';

// ---------- 传输 Worker（transport.worker.ts） ----------
// 共享 Worker 下每条消息都带 slotId，Worker 内部按 slotId 维护多路 transport/demuxer，
// 主线程 Hub 据此把回传消息路由到对应通道。
export type TransportWorkerInbound =
  | { type: 'init'; slotId: string; opts: SourceOptions }
  | { type: 'batchAck'; slotId: string; batchId: number }
  | { type: 'close'; slotId: string };

export type TransportMediaEvent =
  | { type: 'rawVideoData'; data: ArrayBuffer; byteOffset: number; byteLength: number }
  | { type: 'videoConfig'; config: VideoConfig }
  | { type: 'videoPacket'; packet: VideoPacket }
  | { type: 'audioConfig'; config: AudioConfig }
  | { type: 'audioPacket'; packet: AudioPacket };

export type TransportWorkerOutbound =
  | { type: 'open'; slotId: string }
  | { type: 'mediaBatch'; slotId: string; batchId: number; events: TransportMediaEvent[] }
  | { type: 'stats'; slotId: string; stats: TransportStats }
  | { type: 'error'; slotId: string; code: string; message: string }
  | {
    type: 'close';
    slotId: string;
    reason: string;
    code: number;
    wasClean: boolean;
    willReconnect: boolean;
  };

// ---------- 解码 Worker（decoder.worker.ts） ----------
export type DecoderWorkerInbound =
  | { type: 'configure'; config: VideoConfig; slotId: string; mode: DecoderMode; assets?: DecoderAssetOptions }
  | { type: 'decode'; packet: VideoPacket; slotId: string }
  | { type: 'configureAudio'; config: AudioConfig; slotId: string; outputSampleRate?: number; assets?: DecoderAssetOptions }
  | { type: 'decodeAudio'; packet: AudioPacket; slotId: string }
  | { type: 'flush'; slotId: string }
  | { type: 'reset'; slotId: string }
  | { type: 'close'; slotId: string };

export type DecoderWorkerOutbound =
  | { type: 'configured'; slotId: string; backend: 'webcodecs-hw' | 'webcodecs-sw' | 'wasm-ffmpeg' }
  | { type: 'frame'; slotId: string; frame: VideoFrame; pts: number; dur: number }
  | { type: 'audioPcm'; slotId: string; pts: number; sampleRate: number; channels: number; planes: ArrayBuffer[] }
  | { type: 'stats'; slotId: string; fps: number; dropped: number }
  | { type: 'error'; slotId: string; code: string; fatal: boolean; message: string };
