import { MonitorSlot } from './MonitorSlot';
import { WallLayoutEngine } from './WallLayoutEngine';
import { MultiSlotRenderer } from '@renderer/MultiSlotRenderer';
import { OverlayManager } from '@ui/OverlayManager';
import type { SourceOptions } from '@shared/protocol';
import type { SlotStats } from '@shared/stats';
import type { DecoderMode } from '@decoder/IDecoder';
import type { SlotAlarm, SlotId, SlotOverlayState, SlotRect, WallChannel, WallLayoutOptions } from './wall-types';

export interface MonitorWallOptions {
  capacity?: number;
  decoderMode?: DecoderMode;
  canvas?: HTMLCanvasElement;
  overlay?: HTMLElement;
  container?: HTMLElement;
  gap?: number;
  layout?: WallLayoutOptions;
  borderRadius?: number;
}

type Listener<T> = (data: T) => void;
interface WallEvents { slotStats: SlotStats; slotError: { slotId: string; error: Error }; }

/** Owns all slot lifecycles, shared rendering, layout and DOM overlays. */
export class MonitorWall {
  readonly capacity: number;
  readonly decoderMode: DecoderMode;
  private readonly slots = new Map<SlotId, MonitorSlot>();
  private readonly states = new Map<SlotId, SlotOverlayState>();
  private readonly layoutEngine = new WallLayoutEngine();
  private readonly renderer: MultiSlotRenderer | null;
  private readonly overlays: OverlayManager | null;
  private readonly canvas: HTMLCanvasElement | null;
  private readonly container: HTMLElement | null;
  private readonly gap: number;
  private layoutOptions: WallLayoutOptions;
  private borderRadius: number;
  private readonly slotAreas = new Map<SlotId, string>();
  private layout = new Map<SlotId, SlotRect>();
  private focusedSlotId: SlotId | undefined;
  private listeners = new Map<keyof WallEvents, Set<Listener<unknown>>>();
  private resizeObserver: ResizeObserver | null = null;

  constructor(opts: MonitorWallOptions = {}) {
    this.capacity = opts.capacity ?? 32;
    this.decoderMode = opts.decoderMode ?? 'auto';
    this.canvas = opts.canvas ?? null;
    this.container = opts.container ?? opts.canvas?.parentElement ?? null;
    this.gap = opts.gap ?? 4;
    this.layoutOptions = { ...(opts.layout ?? {}), ...(opts.gap === undefined ? {} : { gap: opts.gap }) };
    this.borderRadius = Math.max(0, opts.borderRadius ?? opts.layout?.borderRadius ?? 0);
    this.renderer = this.canvas ? new MultiSlotRenderer(this.canvas) : null;
    this.overlays = opts.overlay ? new OverlayManager(opts.overlay, (slotId) => {
      this.setFocusedSlot(this.focusedSlotId === slotId ? undefined : slotId);
      void this.requestFullscreen();
    }) : null;
    if (this.container && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.container);
    }
    this.resize();
  }

  bindChannels(channels: readonly WallChannel[]): void {
    if (channels.length > this.capacity) throw new Error(`MonitorWall capacity exceeded (${this.capacity})`);
    if (!this.renderer) throw new Error('bindChannels requires a shared canvas');
    const wanted = new Set(channels.map((channel) => channel.slotId));
    for (const slotId of this.slots.keys()) if (!wanted.has(slotId)) this.unbind(slotId);
    for (const channel of channels) {
      if (channel.gridArea) this.slotAreas.set(channel.slotId, channel.gridArea);
      else this.slotAreas.delete(channel.slotId);
      const existing = this.slots.get(channel.slotId);
      if (existing) {
        const state = this.states.get(channel.slotId)!;
        state.title = channel.title ?? channel.slotId;
        this.overlays?.setState(channel.slotId, state);
        continue;
      }
      const slot = new MonitorSlot({ slotId: channel.slotId, source: channel.source, decoderMode: channel.decoderMode ?? this.decoderMode });
      this.attachSlot(slot, channel.title ?? channel.slotId);
      this.slots.set(channel.slotId, slot);
      this.overlays?.ensure(channel.slotId);
    }
    this.resize();
  }

  bindChannel(slotId: string, target: HTMLCanvasElement | HTMLVideoElement, source: SourceOptions, decoderMode = this.decoderMode): MonitorSlot {
    this.unbind(slotId);
    const rect = target.getBoundingClientRect();
    const slot = new MonitorSlot({ slotId, ...(target instanceof HTMLVideoElement ? { video: target } : { canvas: target }), source, decoderMode, size: { w: Math.max(rect.width, 1), h: Math.max(rect.height, 1) } });
    this.attachSlot(slot, slotId);
    this.slots.set(slotId, slot);
    return slot;
  }

  bindVideoChannel(slotId: string, video: HTMLVideoElement, source: SourceOptions, decoderMode = this.decoderMode): MonitorSlot {
    return this.bindChannel(slotId, video, source, decoderMode);
  }

  unbind(slotId: SlotId): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    slot.destroy(); this.slots.delete(slotId); this.states.delete(slotId);
    this.slotAreas.delete(slotId);
    this.renderer?.removeSlot(slotId); this.overlays?.remove(slotId); this.resize();
  }

  setSlotAlarm(slotId: SlotId, alarm?: SlotAlarm): void {
    const state = this.states.get(slotId); if (!state) return;
    state.alarm = alarm; this.overlays?.setState(slotId, state);
  }

  setFocusedSlot(slotId?: SlotId): void {
    this.focusedSlotId = slotId;
    for (const [id, state] of this.states) state.selected = id === slotId;
    this.resize();
  }

  /** Update grid tracks/gap/radius without reconnecting any channel. */
  setLayoutOptions(options: WallLayoutOptions): void {
    this.layoutOptions = { ...options };
    this.borderRadius = Math.max(0, options.borderRadius ?? this.borderRadius);
    this.resize();
  }

  async requestFullscreen(): Promise<void> {
    if (this.container?.requestFullscreen) await this.container.requestFullscreen();
  }

  resize(): void {
    const target = this.container ?? this.canvas; if (!target) return;
    const rect = target.getBoundingClientRect();
    this.layout = this.layoutEngine.compute({ width: Math.max(rect.width, 1), height: Math.max(rect.height, 1), slotIds: [...this.slots.keys()], gap: this.gap, layout: this.layoutOptions, slotAreas: this.slotAreas, focusedSlotId: this.focusedSlotId });
    this.renderer?.resize({ width: Math.max(rect.width, 1), height: Math.max(rect.height, 1) });
    this.renderer?.setLayout(this.layout); this.renderer?.setBorderRadius(this.borderRadius); this.overlays?.setLayout(this.layout, this.borderRadius);
  }

  destroy(): void {
    this.resizeObserver?.disconnect();
    for (const slot of this.slots.values()) slot.destroy();
    this.slots.clear(); this.states.clear(); this.slotAreas.clear(); this.renderer?.dispose(); this.overlays?.clear();
  }

  /** Remove all channels while keeping the wall renderer reusable. */
  clear(): void {
    for (const slotId of [...this.slots.keys()]) this.unbind(slotId);
  }

  on<E extends keyof WallEvents>(event: E, listener: Listener<WallEvents[E]>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as Listener<unknown>);
    return () => this.listeners.get(event)?.delete(listener as Listener<unknown>);
  }

  getSlot(slotId: SlotId): MonitorSlot | undefined { return this.slots.get(slotId); }
  get slotCount(): number { return this.slots.size; }

  private attachSlot(slot: MonitorSlot, title: string): void {
    const state: SlotOverlayState = { title, status: 'idle', selected: false, muted: true };
    this.states.set(slot.slotId, state);
    slot.on('videoConfig', (config) => this.renderer?.setVideoConfig(slot.slotId, config));
    slot.on('frame', ({ frame }) => this.renderer?.submitFrame(slot.slotId, frame));
    slot.on('status', (status) => { const current = this.states.get(slot.slotId); if (current) { current.status = status; this.overlays?.setState(slot.slotId, current); } });
    slot.on('stats', (stats) => this.emit('slotStats', stats));
    slot.on('error', (error) => this.emit('slotError', { slotId: slot.slotId, error }));
    this.overlays?.ensure(slot.slotId); this.overlays?.setState(slot.slotId, state);
  }

  private emit<E extends keyof WallEvents>(event: E, data: WallEvents[E]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      try { (listener as Listener<WallEvents[E]>)(data); } catch (error) { console.error(`[wall] ${String(event)} listener threw`, error); }
    }
  }
}
