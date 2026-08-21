import { MonitorSlot } from './MonitorSlot';
import type { SourceOptions } from '@shared/protocol';
import type { SlotStats } from '@shared/stats';

export interface MonitorWallOptions {
  capacity?: number;
  debug?: boolean;
}

type Listener<T> = (data: T) => void;

interface WallEvents {
  slotStats: SlotStats;
  slotError: { slotId: string; error: Error };
}

/**
 * MVP MonitorWall: manages a single MonitorSlot.
 * Future iterations will manage up to 32 slots with a single OffscreenCanvas + instanced rendering.
 */
export class MonitorWall {
  readonly capacity: number;
  private debug: boolean;
  private slot: MonitorSlot | null = null;

  private listeners = new Map<keyof WallEvents, Set<Listener<unknown>>>();

  constructor(opts: MonitorWallOptions = {}) {
    this.capacity = opts.capacity ?? 32;
    this.debug = opts.debug ?? false;
  }

  /** Mount a single-channel slot onto the given canvas. */
  bindChannel(slotId: string, canvas: HTMLCanvasElement, source: SourceOptions): MonitorSlot {
    if (this.slot) {
      this.slot.destroy();
      this.slot = null;
    }
    const r = canvas.getBoundingClientRect();
    const slot = new MonitorSlot({
      slotId,
      canvas,
      source,
      size: { w: Math.max(r.width, 1), h: Math.max(r.height, 1) },
    });
    slot.on('stats', (stats) => this.emit('slotStats', stats));
    slot.on('error', (err) => this.emit('slotError', { slotId, error: err }));
    this.slot = slot;
    if (this.debug) console.info(`[wall] bound slot ${slotId} -> ${source.url}`);
    return slot;
  }

  destroy(): void {
    this.slot?.destroy();
    this.slot = null;
  }

  on<E extends keyof WallEvents>(event: E, listener: Listener<WallEvents[E]>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as Listener<unknown>);
    return () => this.listeners.get(event)?.delete(listener as Listener<unknown>);
  }

  private emit<E extends keyof WallEvents>(event: E, data: WallEvents[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const l of set) {
      try {
        (l as Listener<WallEvents[E]>)(data);
      } catch (err) {
        console.error(`[wall] listener for ${String(event)} threw`, err);
      }
    }
  }
}