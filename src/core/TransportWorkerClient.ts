/**
 * Main-thread side of the transport Worker.
 * One TransportWorkerClient per slot.
 */

import TransportWorker from '../workers/transport.worker?worker';
import type {
  TransportWorkerInbound,
  TransportWorkerOutbound,
} from '@shared/messages';
import type { SourceOptions } from '@shared/protocol';
import type {
  AudioConfig,
  AudioPacket,
  VideoConfig,
  VideoPacket,
} from '@shared/media';
import type { TransportStats } from '@shared/stats';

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
  private worker: Worker;
  private handlers: TransportWorkerHandlers;

  constructor(handlers: TransportWorkerHandlers) {
    this.handlers = handlers;
    this.worker = new TransportWorker();
    this.worker.onmessage = (e: MessageEvent<TransportWorkerOutbound>) => {
      const msg = e.data;
      switch (msg.type) {
        case 'open':
          this.handlers.onOpen?.();
          break;
        case 'close':
          this.handlers.onClose?.(msg.reason);
          break;
        case 'videoConfig':
          this.handlers.onVideoConfig?.(msg.config);
          break;
        case 'audioConfig':
          this.handlers.onAudioConfig?.(msg.config);
          break;
        case 'videoPacket':
          this.handlers.onVideoPacket?.(msg.packet);
          break;
        case 'audioPacket':
          this.handlers.onAudioPacket?.(msg.packet);
          break;
        case 'stats':
          this.handlers.onStats?.(msg.stats);
          break;
        case 'error':
          this.handlers.onError?.(new Error(`[${msg.code}] ${msg.message}`));
          break;
      }
    };
    this.worker.onerror = (e) => {
      this.handlers.onError?.(new Error(e.message || 'worker error'));
    };
  }

  start(opts: SourceOptions): void {
    this.send({ type: 'init', opts });
  }

  reset(): void {
    this.send({ type: 'reset' });
  }

  close(): void {
    this.send({ type: 'close' });
  }

  terminate(): void {
    this.worker.terminate();
  }

  private send(msg: TransportWorkerInbound, transfer?: Transferable[]): void {
    // ArrayBuffer 通过 Transferable 转移所有权，减少主线程与 Worker 间的复制开销。
    this.worker.postMessage(msg, transfer ?? []);
  }
}
