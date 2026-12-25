/**
 * 跨线程消息协议。
 * 主线程与 Worker 之间通过 postMessage 传递的所有数据都必须在此处定义类型。
 */
// 所有跨线程字段集中定义，避免两端字段变化产生静默协议不兼容。

import type { VideoConfig, VideoPacket, AudioConfig, AudioPacket } from './media';
import type { TransportStats } from './stats';
import type { DecoderAssetOptions, SourceOptions } from './protocol';
import type { WorkerDecoderMode } from '../decoder/IDecoder';

// ---------- 传输 Worker（transport.worker.ts） ----------
// 共享 Worker 下每条消息都带 playerId，Worker 内部按 playerId 维护多路 transport/demuxer，
// 主线程 Hub 据此把回传消息路由到对应通道。
export type TransportWorkerInbound =
  | { type: 'init'; playerId: string; opts: SourceOptions }
  | { type: 'batchAck'; playerId: string; batchId: number }
  | { type: 'close'; playerId: string };

export type TransportMediaEvent =
  | { type: 'rawVideoData'; data: ArrayBuffer; byteOffset: number; byteLength: number }
  | { type: 'videoConfig'; config: VideoConfig }
  | { type: 'videoPacket'; packet: VideoPacket }
  | { type: 'audioConfig'; config: AudioConfig }
  | { type: 'audioPacket'; packet: AudioPacket };

export type TransportWorkerOutbound =
  | { type: 'open'; playerId: string }
  | { type: 'mediaBatch'; playerId: string; batchId: number; events: TransportMediaEvent[] }
  | { type: 'stats'; playerId: string; stats: TransportStats }
  | { type: 'error'; playerId: string; code: string; message: string }
  | {
    type: 'close';
    playerId: string;
    reason: string;
    code: number;
    wasClean: boolean;
    willReconnect: boolean;
  };

// ---------- 解码 Worker（decoder.worker.ts） ----------
export type DecoderWorkerInbound =
  | { type: 'configure'; config: VideoConfig; playerId: string; mode: WorkerDecoderMode; assets?: DecoderAssetOptions }
  | { type: 'decode'; packet: VideoPacket; playerId: string }
  | { type: 'configureAudio'; config: AudioConfig; playerId: string; outputSampleRate?: number; assets?: DecoderAssetOptions }
  | { type: 'decodeAudio'; packet: AudioPacket; playerId: string }
  | { type: 'flush'; playerId: string }
  | { type: 'reset'; playerId: string }
  | { type: 'close'; playerId: string };

export type DecoderWorkerOutbound =
  | { type: 'configured'; playerId: string; backend: 'webcodecs-hw' | 'webcodecs-sw' | 'wasm-ffmpeg' }
  | { type: 'frame'; playerId: string; frame: VideoFrame; pts: number; dur: number }
  | { type: 'audioPcm'; playerId: string; pts: number; sampleRate: number; channels: number; planes: ArrayBuffer[] }
  | { type: 'stats'; playerId: string; fps: number; dropped: number }
  | { type: 'error'; playerId: string; code: string; fatal: boolean; message: string };
