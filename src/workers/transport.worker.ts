/// <reference lib="webworker" />

/**
 * 共享传输 Worker。
 *
 * - FLV：在 Worker 内解复用为 VideoConfig/VideoPacket/AudioPacket；
 * - 裸 H.264/H.265：剥离每个 WebSocket 消息的私有头后，原样交给主线程 JMuxer；
 * - 每路连接由 playerId 隔离，所有回传消息都携带 playerId。
 */

import { TransportFactory } from '../transport/TransportFactory';
import { createDemuxer } from '../demuxer/DemuxerFactory';
import { RawPacketDemuxer } from '../demuxer/RawPacketDemuxer';
import type { TransportMediaEvent, TransportWorkerInbound, TransportWorkerOutbound } from '../shared/messages';
import type { ITransport } from '../transport/ITransport';
import type { IDemuxer } from '../demuxer/IDemuxer';
import { isRawAnnexBProtocol, type SourceOptions } from '../shared/protocol';
import type { AudioPacket, VideoPacket } from '../shared/media';
import { DEFAULT_RAW_PACKET_HEADER_BYTES } from '../shared/defaults';

declare const self: DedicatedWorkerGlobalScope;

interface ConnectionContext {
  transport: ITransport;
  /** 裸 Annex-B 不需要项目内 Demuxer，因此该字段为空。 */
  demuxer?: IDemuxer;
  outbound: OutboundQueue;
}

interface OutboundQueue {
  events: TransportMediaEvent[];
  queuedBytes: number;
  nextBatchId: number;
  inFlight: Set<number>;
  flushTimer: ReturnType<typeof setTimeout> | null;
  awaitingKeyframe: boolean;
}

const MAX_IN_FLIGHT_BATCHES = 2;
const MAX_BATCH_EVENTS = 64;
const MAX_OUTBOUND_EVENTS = 256;
const MAX_OUTBOUND_BYTES = 12 * 1024 * 1024;
const BATCH_WINDOW_MS = 8;

const connections = new Map<string, ConnectionContext>();

function post(msg: TransportWorkerOutbound, transfer?: Transferable[]): void {
  self.postMessage(msg, transfer ?? []);
}

self.onmessage = async (e: MessageEvent<TransportWorkerInbound>) => {
  const msg = e.data;
  try {
    switch (msg.type) {
      case 'init': {
        await init(msg.playerId, msg.opts);
        break;
      }
      case 'close': {
        destroyConnection(msg.playerId, 'client-close');
        break;
      }
      case 'batchAck': {
        acknowledgeBatch(msg.playerId, msg.batchId);
        break;
      }
    }
  } catch (err) {
    post({
      type: 'error',
      playerId: 'playerId' in msg ? msg.playerId : 'unknown',
      code: 'WORKER_INTERNAL',
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

function destroyConnection(playerId: string, reason: string): void {
  const ctx = connections.get(playerId);
  if (!ctx) return;
  ctx.demuxer?.reset();
  if (ctx.outbound.flushTimer !== null) clearTimeout(ctx.outbound.flushTimer);
  ctx.transport.close(reason);
  connections.delete(playerId);
}

async function init(playerId: string, opts: SourceOptions): Promise<void> {
  // 同一 playerId 重复 init（例如重连或重绑）先清理旧的一路，避免句柄泄漏与串台。
  destroyConnection(playerId, 're-init');

  const transport = TransportFactory.create(opts, playerId);
  const rawAnnexB = isRawAnnexBProtocol(opts.protocol);
  const demuxer = rawAnnexB ? undefined : createDemuxer(opts.protocol);
  connections.set(playerId, { transport, demuxer, outbound: createOutboundQueue() });

  transport.on('open', () => {
    post({ type: 'open', playerId });
  });

  let rawDemuxer: RawPacketDemuxer | undefined;
  if (rawAnnexB) {
    rawDemuxer = bindRawAnnexBTransport(transport, playerId, opts);
  } else if (demuxer) {
    bindDemuxedTransport(transport, demuxer, playerId);
  }

  transport.on('stats', (stats) => {
    post({ type: 'stats', playerId, stats: rawDemuxer ? { ...stats, ...rawDemuxer.getHeaderStats() } : stats });
  });

  transport.on('error', (err) => {
    post({ type: 'error', playerId, code: 'TRANSPORT_ERROR', message: err.message });
  });

  transport.on('close', (event) => post({ type: 'close', playerId, ...event }));

  try {
    await transport.connect();
  } catch (error) {
    // close/re-init 会主动取消尚未完成的连接；该连接已失效时无需再向主线程报错。
    if (connections.get(playerId)?.transport !== transport) return;
    throw error;
  }
}

/**
 * 裸流消息只做协议层处理，不在 Worker 内解析 NALU。
 *
 * 私有头必须按“每条 WebSocket 二进制消息”剥离，而不能在连续码流中统一跳过一次。
 * 剥离后的 ArrayBuffer 通过 transferable 发送，避免主线程再复制一份视频数据。
 */
function bindRawAnnexBTransport(
  transport: ITransport,
  playerId: string,
  opts: SourceOptions,
): RawPacketDemuxer | undefined {
  if (opts.rawPacketParser) {
    const demuxer = new RawPacketDemuxer(opts.rawPacketParser, !!opts.receiveAudio, {
      onRawVideoData: (data) => queueMedia(playerId, {
        type: 'rawVideoData', data: data.buffer as ArrayBuffer,
        byteOffset: data.byteOffset, byteLength: data.byteLength,
      }),
      onAudioConfig: (config) => queueMedia(playerId, { type: 'audioConfig', config }),
      onAudioPacket: (packet) => queueMedia(playerId, { type: 'audioPacket', packet }),
    }, (message) => post({ type: 'error', playerId, code: 'DEMUXER_ERROR', message }), opts.protocol);
    transport.on('open', () => demuxer.reset());
    transport.on('data', (bytes) => demuxer.feed(bytes));
    return demuxer;
  }
  const headerBytes = normalizeRawPacketHeaderBytes(opts.rawPacketHeaderBytes);
  transport.on('data', (bytes) => {
    if (bytes.byteLength <= headerBytes) return;
    queueMedia(playerId, {
      type: 'rawVideoData',
      data: bytes.buffer,
      byteOffset: bytes.byteOffset + headerBytes,
      byteLength: bytes.byteLength - headerBytes,
    });
  });
  return undefined;
}

/** 将 FLV 字节送入解复用器，并转发结构化音视频数据。 */
function bindDemuxedTransport(transport: ITransport, demuxer: IDemuxer, playerId: string): void {
  transport.on('data', (bytes) => {
    try {
      demuxer.feed(bytes);
    } catch (err) {
      post({
        type: 'error',
        playerId,
        code: 'DEMUXER_FEED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  demuxer.on('videoConfig', (config) => queueMedia(playerId, { type: 'videoConfig', config }));
  demuxer.on('audioConfig', (config) => queueMedia(playerId, { type: 'audioConfig', config }));
  demuxer.on('videoPacket', (packet: VideoPacket) => {
    queueMedia(playerId, { type: 'videoPacket', packet });
  });
  demuxer.on('audioPacket', (packet: AudioPacket) => {
    queueMedia(playerId, { type: 'audioPacket', packet });
  });
  demuxer.on('error', (err) => {
    post({ type: 'error', playerId, code: 'DEMUXER_ERROR', message: err.message });
  });
}

function createOutboundQueue(): OutboundQueue {
  return {
    events: [], queuedBytes: 0, nextBatchId: 1,
    inFlight: new Set(), flushTimer: null, awaitingKeyframe: false,
  };
}

function queueMedia(playerId: string, event: TransportMediaEvent): void {
  const ctx = connections.get(playerId);
  if (!ctx) return;
  const queue = ctx.outbound;
  if (event.type === 'videoPacket' && queue.awaitingKeyframe) {
    if (!event.packet.isKeyFrame) return;
    queue.awaitingKeyframe = false;
  }
  if (event.type === 'rawVideoData' && queue.awaitingKeyframe) {
    const bytes = new Uint8Array(event.data, event.byteOffset, event.byteLength);
    if (!containsAnnexBRandomAccess(bytes)) return;
    queue.awaitingKeyframe = false;
  }
  queue.events.push(event);
  queue.queuedBytes += mediaEventBytes(event);
  enforceOutboundLimit(queue);
  scheduleFlush(playerId, queue);
}

function enforceOutboundLimit(queue: OutboundQueue): void {
  if (queue.events.length <= MAX_OUTBOUND_EVENTS && queue.queuedBytes <= MAX_OUTBOUND_BYTES) return;
  const latestVideoConfig = findLast(queue.events, 'videoConfig');
  const latestAudioConfig = findLast(queue.events, 'audioConfig');
  let keyframeIndex = -1;
  for (let index = queue.events.length - 1; index >= 0; index--) {
    const event = queue.events[index];
    if (event?.type === 'videoPacket' && event.packet.isKeyFrame) {
      keyframeIndex = index;
      break;
    }
  }
  const retained: TransportMediaEvent[] = [];
  if (latestVideoConfig) retained.push(latestVideoConfig);
  if (latestAudioConfig) retained.push(latestAudioConfig);
  if (keyframeIndex >= 0) {
    retained.push(...queue.events.slice(keyframeIndex));
  } else {
    queue.awaitingKeyframe = queue.events.some((event) => event.type === 'videoPacket');
  }
  queue.events = retained;
  queue.queuedBytes = queue.events.reduce((total, event) => total + mediaEventBytes(event), 0);
  if (queue.events.length > MAX_OUTBOUND_EVENTS || queue.queuedBytes > MAX_OUTBOUND_BYTES) {
    // 一个完整 GOP 本身已超过硬上限时不能从中间截断，否则解码器会收到无参考帧。
    const configs: TransportMediaEvent[] = [];
    if (latestVideoConfig) configs.push(latestVideoConfig);
    if (latestAudioConfig) configs.push(latestAudioConfig);
    queue.events = configs;
    queue.queuedBytes = 0;
    queue.awaitingKeyframe = true;
  }
}

function scheduleFlush(playerId: string, queue: OutboundQueue): void {
  if (queue.flushTimer !== null || queue.inFlight.size >= MAX_IN_FLIGHT_BATCHES || queue.events.length === 0) return;
  queue.flushTimer = setTimeout(() => {
    queue.flushTimer = null;
    flushMedia(playerId);
  }, BATCH_WINDOW_MS);
}

function flushMedia(playerId: string): void {
  const queue = connections.get(playerId)?.outbound;
  if (!queue || queue.inFlight.size >= MAX_IN_FLIGHT_BATCHES || queue.events.length === 0) return;
  const events = queue.events.splice(0, MAX_BATCH_EVENTS);
  for (const event of events) queue.queuedBytes -= mediaEventBytes(event);
  const batchId = queue.nextBatchId++;
  queue.inFlight.add(batchId);
  const transfer: Transferable[] = [];
  for (const event of events) {
    if (event.type === 'rawVideoData') transfer.push(event.data);
    else if (event.type === 'videoPacket' || event.type === 'audioPacket') transfer.push(event.packet.data);
  }
  post({ type: 'mediaBatch', playerId, batchId, events }, transfer);
  scheduleFlush(playerId, queue);
}

function acknowledgeBatch(playerId: string, batchId: number): void {
  const queue = connections.get(playerId)?.outbound;
  if (!queue) return;
  queue.inFlight.delete(batchId);
  scheduleFlush(playerId, queue);
}

function mediaEventBytes(event: TransportMediaEvent): number {
  if (event.type === 'rawVideoData') return event.byteLength;
  if (event.type === 'videoPacket' || event.type === 'audioPacket') return event.packet.data.byteLength;
  return 0;
}

function findLast<T extends TransportMediaEvent['type']>(
  events: TransportMediaEvent[],
  type: T,
): Extract<TransportMediaEvent, { type: T }> | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event?.type === type) return event as Extract<TransportMediaEvent, { type: T }>;
  }
  return undefined;
}

function containsAnnexBRandomAccess(bytes: Uint8Array): boolean {
  for (let index = 0; index + 3 < bytes.length; index++) {
    let header = -1;
    if (bytes[index] === 0 && bytes[index + 1] === 0 && bytes[index + 2] === 1) {
      header = bytes[index + 3] ?? -1;
    } else if (index + 4 < bytes.length && bytes[index] === 0 && bytes[index + 1] === 0
      && bytes[index + 2] === 0 && bytes[index + 3] === 1) {
      header = bytes[index + 4] ?? -1;
    }
    if (header < 0) continue;
    const h264Type = header & 0x1f;
    const h265Type = (header >> 1) & 0x3f;
    if (h264Type === 5 || (h265Type >= 16 && h265Type <= 21)) return true;
  }
  return false;
}

/** 规范化私有头长度：未配置或非法时使用设备当前默认值 28。 */
function normalizeRawPacketHeaderBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_RAW_PACKET_HEADER_BYTES;
  if (!Number.isFinite(value) || value < 0) return DEFAULT_RAW_PACKET_HEADER_BYTES;
  return Math.floor(value);
}
