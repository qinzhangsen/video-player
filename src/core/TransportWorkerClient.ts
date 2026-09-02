/**
 * Main-thread side of the transport Worker.
 *
 * 32 路视频墙下不再"每路一个 Worker"。TransportWorkerClient 退化为一个"句柄"，
 * 只向共享的 TransportWorkerHub 注册/注销自身 slotId，实际的 Worker 由 Hub 统一持有。
 */

import type { SourceOptions } from '../shared/protocol';
import type {
  AudioConfig,
  AudioPacket,
  VideoConfig,
  VideoPacket,
} from '../shared/media';
import type { TransportStats } from '../shared/stats';
import { TransportWorkerHub } from './TransportWorkerHub';

export interface TransportWorkerHandlers {
  onOpen?: () => void;
  onClose?: (reason: string) => void;
  onVideoConfig?: (config: VideoConfig) => void;
  onAudioConfig?: (config: AudioConfig) => void;
  onVideoPacket?: (packet: VideoPacket) => void;
  onAudioPacket?: (packet: AudioPacket) => void;
  onStats?: (stats: TransportStats) => void;
  onError?: (err: Error) => void;
}

export class TransportWorkerClient {
  private slotId: string;
  private hub: TransportWorkerHub;

  constructor(slotId: string, handlers: TransportWorkerHandlers, hub = TransportWorkerHub.instance()) {
    this.slotId = slotId;
    this.hub = hub;
    this.hub.register(slotId, handlers);
  }

  start(opts: SourceOptions): void {
    this.hub.send({ type: 'init', slotId: this.slotId, opts });
  }

  reset(): void {
    this.hub.send({ type: 'reset', slotId: this.slotId });
  }

  close(): void {
    this.hub.send({ type: 'close', slotId: this.slotId });
  }

  /**
   * 共享 Worker 语义下，terminate 只销毁本 slot 在 Worker 内的资源并注销回调，
   * 绝不能终止整个 Worker（会拖垮其他通道）。
   */
  terminate(): void {
    this.hub.send({ type: 'close', slotId: this.slotId });
    this.hub.unregister(this.slotId);
  }
}
