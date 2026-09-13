/**
 * 共享解码 Worker 池的"集线器"：全局只有一个实例，持有唯一的 decoder Worker，
 * 负责把 Worker 回传的消息按 slotId 路由到对应的 DecoderWorkerClient 回调。
 *
 * 设计要点：
 * - 单例（instance()），避免每路各起一个 Worker。
 * - register/unregister 管理 slotId → handlers 映射，slotId 必须全局唯一。
 * - worker.onerror 是 Worker 级全局事件，共享后广播给所有已注册 slot，
 *   而不是只报给一个（避免错误被吞掉）。
 */

import DecoderWorker from '../workers/decoder.worker?worker&inline';
import type {
  DecoderWorkerInbound,
  DecoderWorkerOutbound,
} from '../shared/messages';
import type { DecoderBackend } from '../decoder/IDecoder';
import type { DecoderWorkerHandlers } from './DecoderWorkerClient';

const MAX_SLOTS = 36;

export class DecoderWorkerHub {
  private static shared: DecoderWorkerHub | null = null;

  private worker: Worker;
  private handlers = new Map<string, DecoderWorkerHandlers>();

  constructor() {
    this.worker = new DecoderWorker();
    this.worker.onmessage = (e: MessageEvent<DecoderWorkerOutbound>) => {
      this.dispatch(e.data);
    };
    this.worker.onerror = (e) => {
      // Worker 级全局错误：广播给所有 slot，避免静默丢失。
      const err = { code: 'WORKER', fatal: true, message: e.message || 'worker error' };
      for (const h of this.handlers.values()) h.onError?.(err);
    };
  }

  static instance(): DecoderWorkerHub {
    if (!DecoderWorkerHub.shared) DecoderWorkerHub.shared = new DecoderWorkerHub();
    return DecoderWorkerHub.shared;
  }

  dispose(): void {
    this.worker.terminate();
    this.handlers.clear();
  }

  /** 是否已实例化底层 Worker（用于验证共享池：无论多少路都应只有一个）。 */
  static isInstantiated(): boolean {
    return DecoderWorkerHub.shared !== null;
  }

  /** 当前注册的 slot 数量。 */
  get slotCount(): number {
    return this.handlers.size;
  }

  register(slotId: string, handlers: DecoderWorkerHandlers): void {
    if (this.handlers.has(slotId)) {
      throw new Error(`DecoderWorkerHub: duplicate slotId '${slotId}'`);
    }
    if (this.handlers.size >= MAX_SLOTS) {
      throw new Error(`DecoderWorkerHub: exceeding ${MAX_SLOTS} slots`);
    }
    this.handlers.set(slotId, handlers);
  }

  unregister(slotId: string): void {
    this.handlers.delete(slotId);
  }

  send(msg: DecoderWorkerInbound, transfer?: Transferable[]): void {
    this.worker.postMessage(msg, transfer ?? []);
  }

  private dispatch(msg: DecoderWorkerOutbound): void {
    const handlers = this.handlers.get(msg.slotId);
    // 槽位注销后，解码器仍可能完成输出回调。转移过来的帧此时归当前线程所有，
    // 即使没有消费者也必须释放。
    if (!handlers) {
      if (msg.type === 'frame') msg.frame.close();
      return;
    }
    switch (msg.type) {
      case 'configured':
        handlers.onConfigured?.(msg.backend as DecoderBackend);
        break;
      case 'frame':
        if (!handlers.onFrame) {
          msg.frame.close();
          break;
        }
        try {
          handlers.onFrame(msg.frame, msg.pts, msg.dur);
        } catch (error) {
          // 帧在渲染器接管之前投递失败。
          msg.frame.close();
          handlers.onError?.({
            code: 'FRAME_DELIVERY',
            fatal: false,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        break;
      case 'audioPcm':
        handlers.onAudio?.({
          pts: msg.pts,
          sampleRate: msg.sampleRate,
          channels: msg.channels,
          planes: msg.planes,
        });
        break;
      case 'stats':
        handlers.onStats?.({ fps: msg.fps, dropped: msg.dropped, decodeLatencyMs: msg.decodeLatencyMs });
        break;
      case 'error':
        handlers.onError?.({ code: msg.code, fatal: msg.fatal, message: msg.message });
        break;
    }
  }
}
