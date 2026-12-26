/**
 * 传输 Worker 的主线程端。
 *
 * 32 路视频墙下不再"每路一个 Worker"。TransportWorkerClient 退化为一个"句柄"，
 * 只向共享的 TransportWorkerHub 注册/注销自身 playerId，实际的 Worker 由 Hub 统一持有。
 */

import { isRawAnnexBProtocol, type SourceOptions } from '../shared/protocol';
import { RawPacketDemuxer } from '../demuxer/RawPacketDemuxer';
import { classifyError, ErrorCode } from '../shared/error-code';
import type {
  AudioConfig,
  AudioPacket,
  VideoConfig,
  VideoPacket,
} from '../shared/media';
import type { TransportStats } from '../shared/stats';
import { TransportWorkerHub } from './TransportWorkerHub';
import type { PipelineErrorPayload } from '../renderer/types';

export interface TransportClosePayload {
  reason: string;
  code: number;
  wasClean: boolean;
  willReconnect: boolean;
}

export interface TransportWorkerHandlers {
  onOpen?: () => void;
  onClose?: (event: TransportClosePayload) => void;
  /** 已剥离单条 WebSocket 消息私有头的 Annex-B 字节。 */
  onRawVideoData?: (data: Uint8Array) => void;
  onVideoConfig?: (config: VideoConfig) => void;
  onAudioConfig?: (config: AudioConfig) => void;
  onVideoPacket?: (packet: VideoPacket) => void;
  onAudioPacket?: (packet: AudioPacket) => void;
  onStats?: (stats: TransportStats) => void;
  onError?: (err: PipelineErrorPayload) => void;
}

export class TransportWorkerClient {
  private playerId: string;
  private hub: TransportWorkerHub;
  private customDemuxer?: RawPacketDemuxer;

  constructor(playerId: string, private readonly handlers: TransportWorkerHandlers, hub = TransportWorkerHub.instance()) {
    this.playerId = playerId;
    this.hub = hub;
    this.hub.register(playerId, {
      ...handlers,
      onOpen: () => {
        this.customDemuxer?.reset();
        handlers.onOpen?.();
      },
      onRawVideoData: (data) => {
        if (this.customDemuxer) this.customDemuxer.feed(data);
        else handlers.onRawVideoData?.(data);
      },
    });
  }

  start(opts: SourceOptions): void {
    this.customDemuxer = undefined;
    // 函数无法 structured clone，保留在主线程，Worker 转交未剥头的完整消息。
    if (typeof opts.rawPacketParser === 'function') {
      if (isRawAnnexBProtocol(opts.protocol)) {
        this.customDemuxer = new RawPacketDemuxer(opts.rawPacketParser, !!opts.receiveAudio, this.handlers,
          (message) => this.handlers.onError?.({
            code: ErrorCode.DEMUXER_ERROR, severity: classifyError(ErrorCode.DEMUXER_ERROR), fatal: false, message,
          }));
      }
      opts = { ...opts, rawPacketParser: undefined, rawPacketHeaderBytes: 0 };
    }
    this.hub.send({ type: 'init', playerId: this.playerId, opts });
  }

  close(): void {
    this.hub.send({ type: 'close', playerId: this.playerId });
  }

  /**
   * 共享 Worker 语义下，terminate 只销毁本实例 在 Worker 内的资源并注销回调，
   * 绝不能终止整个 Worker（会拖垮其他通道）。
   */
  terminate(): void {
    this.hub.send({ type: 'close', playerId: this.playerId });
    this.hub.unregister(this.playerId);
  }
}
