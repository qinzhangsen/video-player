/**
 * 共享传输 Worker 池的"集线器"：全局只有一个实例，持有唯一的 transport Worker，
 * 负责把 Worker 回传的消息按 slotId 路由到对应的 TransportWorkerClient 回调。
 *
 * FLV 解复用是轻量工作，32 路共享单个 Worker 足够；如需并行可后续扩为小池。
 */

import TransportWorker from '../workers/transport.worker?worker&inline';
import type {
  TransportWorkerInbound,
  TransportWorkerOutbound,
} from '../shared/messages';
import type { TransportWorkerHandlers } from './TransportWorkerClient';

const MAX_SLOTS = 64;

export class TransportWorkerHub {
  private static shared: TransportWorkerHub | null = null;

  private worker: Worker;
  private handlers = new Map<string, TransportWorkerHandlers>();

  constructor() {
    this.worker = new TransportWorker();
    this.worker.onmessage = (e: MessageEvent<TransportWorkerOutbound>) => {
      this.dispatch(e.data);
    };
    this.worker.onerror = (e) => {
      const err = new Error(e.message || 'worker error');
      for (const h of this.handlers.values()) h.onError?.(err);
    };
  }

  static instance(): TransportWorkerHub {
    if (!TransportWorkerHub.shared) TransportWorkerHub.shared = new TransportWorkerHub();
    return TransportWorkerHub.shared;
  }

  dispose(): void {
    this.worker.terminate();
    this.handlers.clear();
  }

  /** 是否已实例化底层 Worker（用于验证共享池：无论多少路都应只有一个）。 */
  static isInstantiated(): boolean {
    return TransportWorkerHub.shared !== null;
  }

  /** 当前注册的 slot 数量。 */
  get slotCount(): number {
    return this.handlers.size;
  }

  register(slotId: string, handlers: TransportWorkerHandlers): void {
    if (this.handlers.has(slotId)) {
      throw new Error(`TransportWorkerHub: duplicate slotId '${slotId}'`);
    }
    if (this.handlers.size >= MAX_SLOTS) {
      throw new Error(`TransportWorkerHub: exceeding ${MAX_SLOTS} slots`);
    }
    this.handlers.set(slotId, handlers);
  }

  unregister(slotId: string): void {
    this.handlers.delete(slotId);
  }

  send(msg: TransportWorkerInbound, transfer?: Transferable[]): void {
    this.worker.postMessage(msg, transfer ?? []);
  }

  private dispatch(msg: TransportWorkerOutbound): void {
    const handlers = this.handlers.get(msg.slotId);
    if (!handlers) return;
    switch (msg.type) {
      case 'open':
        handlers.onOpen?.();
        break;
      case 'close':
        handlers.onClose?.(msg.reason);
        break;
      case 'videoConfig':
        handlers.onVideoConfig?.(msg.config);
        break;
      case 'audioConfig':
        handlers.onAudioConfig?.(msg.config);
        break;
      case 'videoPacket':
        handlers.onVideoPacket?.(msg.packet);
        break;
      case 'audioPacket':
        handlers.onAudioPacket?.(msg.packet);
        break;
      case 'stats':
        handlers.onStats?.(msg.stats);
        break;
      case 'error':
        handlers.onError?.(new Error(`[${msg.code}] ${msg.message}`));
        break;
    }
  }
}
