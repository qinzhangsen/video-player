// 监控墙管理通道生命周期，并向外转发各通道状态和统计信息。
import { MonitorSlot } from './MonitorSlot';
import type { SourceOptions } from '@shared/protocol';
import type { SlotStats } from '@shared/stats';
import type { DecoderMode } from '@decoder/IDecoder';

export interface MonitorWallOptions {
  capacity?: number;
  /** 全局默认解码策略，可在 bindChannel 的第四个参数中覆盖。 */
  decoderMode?: DecoderMode;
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
  readonly decoderMode: DecoderMode;
  private slot: MonitorSlot | null = null;

  private listeners = new Map<keyof WallEvents, Set<Listener<unknown>>>();

  constructor(opts: MonitorWallOptions = {}) {
    this.capacity = opts.capacity ?? 32;
    this.decoderMode = opts.decoderMode ?? 'auto';
  }

  /** Mount a single-channel slot onto a canvas or a Jessibuca-compatible video element. */
  bindChannel(
    slotId: string,
    target: HTMLCanvasElement | HTMLVideoElement,
    source: SourceOptions,
    decoderMode = this.decoderMode,
  ): MonitorSlot {
    if (this.slot) {
      this.slot.destroy();
      this.slot = null;
    }
    const r = target.getBoundingClientRect();
    const renderTarget = target instanceof HTMLVideoElement
      ? { video: target }
      : { canvas: target };
    const slot = new MonitorSlot({
      slotId,
      ...renderTarget,
      source,
      decoderMode,
      size: { w: Math.max(r.width, 1), h: Math.max(r.height, 1) },
    });
    slot.on('stats', (stats) => this.emit('slotStats', stats));
    slot.on('error', (err) => this.emit('slotError', { slotId, error: err }));
    this.slot = slot;
    return slot;
  }

  /** Explicit alias for callers that want to document the video-tag path. */
  bindVideoChannel(slotId: string, video: HTMLVideoElement, source: SourceOptions, decoderMode = this.decoderMode): MonitorSlot {
    return this.bindChannel(slotId, video, source, decoderMode);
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


