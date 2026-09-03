import { MonitorSlot } from './MonitorSlot';
import { WallLayoutEngine } from './WallLayoutEngine';
import { createMultiSlotRenderSurface } from '@renderer/MultiSlotRenderSurface';
import type { MultiSlotRenderSurface } from '@renderer/MultiSlotRenderSurface';
import type { SourceOptions } from '@shared/protocol';
import type { SlotStats } from '@shared/stats';
import type { DecoderMode } from '@decoder/IDecoder';
import type { SlotAlarm, SlotId, SlotOverlayState, SlotRect, VideoFitMode, WallChannel, WallLayoutOptions } from './wall-types';
import type { DecoderAssetOptions } from '@shared/protocol';
import { mergeWallOptions, resolveElement } from './defaults';
import { TransportWorkerHub } from './TransportWorkerHub';
import { DecoderWorkerHub } from './DecoderWorkerHub';

export interface MonitorWallOptions {
  /** Wall host. A selector is resolved with document.querySelector(). */
  container?: HTMLElement | string;
  capacity?: number;
  decoderMode?: DecoderMode;
  autoStart?: boolean;
  /** Video fitting mode. Defaults to preserving the source aspect ratio. */
  fitMode?: VideoFitMode;
  decoder?: DecoderAssetOptions;
  canvas?: HTMLCanvasElement;
  /** @deprecated Overlay DOM is now owned by the host application. */
  overlay?: HTMLElement;
  gap?: number;
  layout?: WallLayoutOptions;
  borderRadius?: number;
  /** Called after layout is computed or resized. The callback receives a read-only snapshot. */
  onLayout?: (layout: ReadonlyMap<SlotId, SlotRect>) => void;
}

type Listener<T> = (data: T) => void;
export interface WallEvents {
  slotStats: SlotStats;
  slotError: { slotId: string; error: Error };
  /** Read-only CSS-pixel rectangles for external DOM/Vue/React overlays. */
  layout: ReadonlyMap<SlotId, SlotRect>;
  /** Current low-frequency state for external controls and labels. */
  slotState: { slotId: SlotId; state: SlotOverlayState };
}

/** Owns slot lifecycles, layout, decoding and the shared WebGL renderer. */
export class MonitorWall {
  readonly capacity: number;
  readonly decoderMode: DecoderMode;
  private fitMode: VideoFitMode;
  private readonly slots = new Map<SlotId, MonitorSlot>();
  private readonly states = new Map<SlotId, SlotOverlayState>();
  private readonly layoutEngine = new WallLayoutEngine();
  private readonly renderer: MultiSlotRenderSurface | null;
  private readonly transportHub: TransportWorkerHub;
  private readonly decoderHub: DecoderWorkerHub;
  private readonly canvas: HTMLCanvasElement | null;
  private readonly container: HTMLElement | null;
  private gap: number;
  private layoutOptions: WallLayoutOptions;
  private borderRadius: number;
  private readonly autoStart: boolean;
  private readonly decoderAssets: DecoderAssetOptions;
  private readonly ownedElements: HTMLElement[] = [];
  private readonly onLayoutCallback?: (layout: ReadonlyMap<SlotId, SlotRect>) => void;
  private readonly ownsWallClass: boolean;
  private destroyed = false;
  private readonly slotAreas = new Map<SlotId, string>();
  private layout = new Map<SlotId, SlotRect>();
  private focusedSlotId: SlotId | undefined;
  private listeners = new Map<keyof WallEvents, Set<Listener<unknown>>>();
  private resizeObserver: ResizeObserver | null = null;

  constructor(opts: MonitorWallOptions = {}) {
    const normalized = mergeWallOptions(opts);
    this.capacity = normalized.capacity;
    this.decoderMode = normalized.decoderMode;
    this.fitMode = normalized.fitMode;
    this.autoStart = normalized.autoStart;
    this.decoderAssets = normalized.decoder;
    this.gap = normalized.gap;
    this.layoutOptions = normalized.layout;
    this.borderRadius = normalized.borderRadius;
    this.onLayoutCallback = opts.onLayout;
    this.container = resolveElement(opts.container) ?? opts.canvas?.parentElement ?? null;
    this.ownsWallClass = Boolean(this.container && !this.container.classList.contains('monitor-wall'));
    if (this.ownsWallClass) this.container?.classList.add('monitor-wall');
    this.canvas = opts.canvas ?? (this.container ? this.createCanvas(this.container) : null);
    this.renderer = this.canvas ? createMultiSlotRenderSurface(this.canvas, this.fitMode) : null;
    this.transportHub = new TransportWorkerHub();
    this.decoderHub = new DecoderWorkerHub();
    if (this.container && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.container);
    }
    this.resize();
  }

  bindChannels(channels: readonly WallChannel[]): void {
    if (this.destroyed) throw new Error('MonitorWall is destroyed');
    if (channels.length > this.capacity) throw new Error(`MonitorWall capacity exceeded (${this.capacity})`);
    if (!this.renderer) throw new Error('bindChannels requires a shared canvas');
    const seen = new Set<SlotId>();
    for (const channel of channels) {
      if (!channel.slotId.trim()) throw new Error('MonitorWall slotId must not be empty');
      if (seen.has(channel.slotId)) throw new Error(`MonitorWall duplicate slotId '${channel.slotId}'`);
      seen.add(channel.slotId);
    }
    const wanted = new Set(channels.map((channel) => channel.slotId));
    for (const slotId of this.slots.keys()) if (!wanted.has(slotId)) this.unbind(slotId);
    for (const channel of channels) {
      if (channel.gridArea) this.slotAreas.set(channel.slotId, channel.gridArea);
      else this.slotAreas.delete(channel.slotId);
      const existing = this.slots.get(channel.slotId);
      if (existing) {
        if (!sameSource(existing.getSource(), channel.source) || (channel.decoderMode ?? this.decoderMode) !== existing.getDecoderMode()) {
          this.unbind(channel.slotId);
        } else {
          const state = this.states.get(channel.slotId)!;
          state.title = channel.title ?? channel.slotId;
          this.renderer?.setSlotRenderPolicy(channel.slotId, {
            profile: channel.renderProfile,
            priority: channel.renderPriority,
          });
          this.emitSlotState(channel.slotId);
          continue;
        }
      }
      const slot = new MonitorSlot({ slotId: channel.slotId, source: channel.source, decoderMode: channel.decoderMode ?? this.decoderMode, fitMode: this.fitMode, autoStart: this.autoStart, decoderAssets: this.decoderAssets, transportHub: this.transportHub, decoderHub: this.decoderHub });
      this.attachSlot(slot, channel.title ?? channel.slotId);
      this.slots.set(channel.slotId, slot);
      this.renderer?.setSlotRenderPolicy(channel.slotId, {
        profile: channel.renderProfile,
        priority: channel.renderPriority,
      });
    }
    this.resize();
  }

  bindChannel(slotId: string, target: HTMLCanvasElement | HTMLVideoElement, source: SourceOptions, decoderMode = this.decoderMode): MonitorSlot {
    if (this.destroyed) throw new Error('MonitorWall is destroyed');
    this.unbind(slotId);
    const rect = target.getBoundingClientRect();
    const slot = new MonitorSlot({ slotId, ...(target instanceof HTMLVideoElement ? { video: target } : { canvas: target }), source, decoderMode, fitMode: this.fitMode, autoStart: this.autoStart, decoderAssets: this.decoderAssets, transportHub: this.transportHub, decoderHub: this.decoderHub, size: { w: Math.max(rect.width, 1), h: Math.max(rect.height, 1) } });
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
    this.renderer?.removeSlot(slotId); this.resize();
  }

  setSlotAlarm(slotId: SlotId, alarm?: SlotAlarm): void {
    const state = this.states.get(slotId); if (!state) return;
    state.alarm = alarm; this.emitSlotState(slotId);
  }

  setFocusedSlot(slotId?: SlotId): void {
    this.focusedSlotId = slotId;
    this.renderer?.setFocusedSlot(slotId);
    for (const [id, state] of this.states) state.selected = id === slotId;
    for (const id of this.states.keys()) this.emitSlotState(id);
    this.resize();
  }

  /** Update grid tracks/gap/radius without reconnecting any channel. */
  setLayoutOptions(options: WallLayoutOptions): void {
    this.layoutOptions = { ...this.layoutOptions, ...options };
    if (options.gap !== undefined) this.gap = Math.max(0, options.gap);
    this.borderRadius = Math.max(0, options.borderRadius ?? this.borderRadius);
    this.resize();
  }

  /** Switch between source-aspect-ratio rendering and slot-filling stretch. */
  setFitMode(mode: VideoFitMode): void {
    this.fitMode = mode;
    this.renderer?.setFitMode(mode);
    for (const slot of this.slots.values()) slot.setFitMode(mode);
  }

  async requestFullscreen(): Promise<void> {
    if (this.container?.requestFullscreen) await this.container.requestFullscreen();
  }

  /** Start all currently bound channels. Safe to call repeatedly. */
  connect(): void {
    if (this.destroyed) throw new Error('MonitorWall is destroyed');
    for (const slot of this.slots.values()) slot.start();
  }

  resize(): void {
    const target = this.container ?? this.canvas; if (!target) return;
    const rect = target.getBoundingClientRect();
    this.layout = this.layoutEngine.compute({ width: Math.max(rect.width, 1), height: Math.max(rect.height, 1), slotIds: [...this.slots.keys()], gap: this.gap, layout: this.layoutOptions, slotAreas: this.slotAreas, focusedSlotId: this.focusedSlotId });
    this.renderer?.resize({ width: Math.max(rect.width, 1), height: Math.max(rect.height, 1) });
    this.renderer?.setLayout(this.layout); this.renderer?.setBorderRadius(this.borderRadius);
    this.emitLayout();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    for (const slot of this.slots.values()) slot.destroy();
    this.slots.clear(); this.states.clear(); this.slotAreas.clear(); this.renderer?.dispose();
    this.transportHub.dispose();
    this.decoderHub.dispose();
    for (const element of this.ownedElements) element.remove();
    if (this.ownsWallClass) this.container?.classList.remove('monitor-wall');
  }

  /** Remove all channels while keeping the wall renderer reusable. */
  clear(): void {
    if (this.destroyed) return;
    for (const slotId of [...this.slots.keys()]) this.unbind(slotId);
  }

  pause(): void {
    for (const slot of this.slots.values()) slot.pause();
  }

  resume(): void {
    this.connect();
  }

  on<E extends keyof WallEvents>(event: E, listener: Listener<WallEvents[E]>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as Listener<unknown>);
    return () => this.listeners.get(event)?.delete(listener as Listener<unknown>);
  }

  getSlot(slotId: SlotId): MonitorSlot | undefined { return this.slots.get(slotId); }
  /** Returns a fresh read-only snapshot in CSS pixels. */
  getLayout(): ReadonlyMap<SlotId, SlotRect> { return this.createLayoutSnapshot(); }
  get slotCount(): number { return this.slots.size; }
  get transportSlotCount(): number { return this.transportHub.slotCount; }
  get decoderSlotCount(): number { return this.decoderHub.slotCount; }

  private attachSlot(slot: MonitorSlot, title: string): void {
    const state: SlotOverlayState = { title, status: 'idle', selected: false, muted: true };
    this.states.set(slot.slotId, state);
    slot.on('videoConfig', (config) => this.renderer?.setVideoConfig(slot.slotId, config));
    slot.on('frame', ({ frame }) => {
      const renderer = this.renderer;
      if (!renderer) {
        frame.close();
        return;
      }
      try {
        renderer.submitFrame(slot.slotId, frame);
      } catch (error) {
        // submitFrame only takes ownership when it completes successfully.
        frame.close();
        this.emit('slotError', {
          slotId: slot.slotId,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      }
    });
    slot.on('status', (status) => { const current = this.states.get(slot.slotId); if (current) { current.status = status; this.emitSlotState(slot.slotId); } });
    slot.on('stats', (stats) => this.emit('slotStats', stats));
    slot.on('error', (error) => this.emit('slotError', { slotId: slot.slotId, error }));
    this.emitSlotState(slot.slotId);
  }

  private createCanvas(container: HTMLElement): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.className = 'wall-canvas';
    container.appendChild(canvas);
    this.ownedElements.push(canvas);
    return canvas;
  }


  private emitLayout(): void {
    const snapshot = this.createLayoutSnapshot();
    this.emit('layout', snapshot);
    this.onLayoutCallback?.(snapshot);
  }

  private createLayoutSnapshot(): ReadonlyMap<SlotId, SlotRect> {
    return new Map([...this.layout.entries()].map(([slotId, rect]) => [
      slotId, Object.freeze({ ...rect }),
    ]));
  }

  private emitSlotState(slotId: SlotId): void {
    const state = this.states.get(slotId);
    if (!state) return;
    this.emit('slotState', { slotId, state: Object.freeze({ ...state, alarm: state.alarm ? { ...state.alarm } : undefined }) });
  }

  private emit<E extends keyof WallEvents>(event: E, data: WallEvents[E]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      try { (listener as Listener<WallEvents[E]>)(data); } catch (error) { console.error(`[wall] ${String(event)} listener threw`, error); }
    }
  }
}

function sameSource(a: SourceOptions, b: SourceOptions): boolean {
  return a.protocol === b.protocol && a.url === b.url && a.roomId === b.roomId
    && JSON.stringify(a.iceServers ?? []) === JSON.stringify(b.iceServers ?? [])
    && a.autoReconnect === b.autoReconnect
    && a.maxReconnectAttempts === b.maxReconnectAttempts
    && a.reconnectDelayMs === b.reconnectDelayMs;
}
