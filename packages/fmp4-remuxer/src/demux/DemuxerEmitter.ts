import type { DemuxEvents } from './types.js';

type Listener<T> = (payload: T) => void;

/** package 内部使用的轻量类型化事件器，不依赖 DOM 或 Node EventEmitter。 */
export class DemuxerEmitter {
  private listeners = new Map<keyof DemuxEvents, Set<Listener<unknown>>>();

  on<E extends keyof DemuxEvents>(event: E, listener: Listener<DemuxEvents[E]>): () => void {
    let listeners = this.listeners.get(event);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(event, listeners);
    }
    listeners.add(listener as Listener<unknown>);
    return () => listeners?.delete(listener as Listener<unknown>);
  }

  protected emit<E extends keyof DemuxEvents>(event: E, payload: DemuxEvents[E]): void {
    const listeners = this.listeners.get(event);
    if (!listeners) return;
    for (const listener of listeners) listener(payload);
  }

  protected removeAllListeners(): void {
    this.listeners.clear();
  }
}
