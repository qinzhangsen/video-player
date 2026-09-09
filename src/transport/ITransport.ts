// 传输层统一接口，屏蔽 WebSocket、HTTP 等来源的差异。
import type { TransportStats } from '@shared/stats';
import type { SourceProtocol } from '@shared/protocol';

/**
 * Minimal event-emitter surface used by transports.
 * Each `on()` returns an unsubscribe function.
 *
 * `data` 携带从网络收到的原始字节(FLV / TS / 裸 H.264 等),由 demuxer 在
 * transport.worker 内部消费。
 */
type Listener<T> = (data: T) => void;

export interface ITransportEvents {
  data: Uint8Array;
  stats: TransportStats;
  error: Error;
  open: void;
  close: { reason: string };
}

export interface ITransport {
  readonly type: SourceProtocol;
  readonly latencyHint: 'ultra-low' | 'low' | 'normal';
  readonly url: string;

  connect(): Promise<void>;
  close(reason?: string): Promise<void>;

  on<E extends keyof ITransportEvents>(event: E, listener: Listener<ITransportEvents[E]>): () => void;

  getStats(): TransportStats;
}

export class TypedEmitter<TEvents> {
  private listeners = new Map<keyof TEvents, Set<Listener<unknown>>>();

  on<E extends keyof TEvents>(event: E, listener: Listener<TEvents[E]>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as Listener<unknown>);
    return () => {
      this.listeners.get(event)?.delete(listener as Listener<unknown>);
    };
  }

  protected emit<E extends keyof TEvents>(event: E, data: TEvents[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const l of set) {
      try {
        (l as Listener<TEvents[E]>)(data);
      } catch (err) {
        console.error(`[emitter] listener for ${String(event)} threw`, err);
      }
    }
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }
}
