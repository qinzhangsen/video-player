import { MonitorSlot } from './MonitorSlot';
import type { SourceOptions } from '@shared/protocol';
import type { DecoderMode } from '@decoder/IDecoder';
import type { VideoFitMode } from './wall-types';
import type { DecoderAssetOptions } from '@shared/protocol';
import { TransportWorkerHub } from './TransportWorkerHub';
import { DecoderWorkerHub } from './DecoderWorkerHub';

export interface MonitorWallOptions {
  capacity?: number;
  decoderMode?: DecoderMode;
  autoStart?: boolean;
  fitMode?: VideoFitMode;
  decoder?: DecoderAssetOptions;
}

/** Global slot registry for simplified API */
const globalSlots = new Map<string, MonitorSlot>();
const globalTransportHub = new TransportWorkerHub();
const globalDecoderHub = new DecoderWorkerHub();
let globalFitMode: VideoFitMode = 'contain';
let globalDecoderMode: DecoderMode = 'auto';
let globalDecoderAssets: DecoderAssetOptions = {};
let globalAutoStart = true;

/** Simplified MonitorWall - global slot management without layout concerns */
export class MonitorWall {
  private constructor() { /* static only */ }

  /**
   * Bind a video element to a slot for decoding.
   * @param video - The video element to render to
   * @param source - The source to decode
   * @param options - Optional slot configuration
   * @returns The created MonitorSlot
   */
  static bindVideoChannel(
    video: HTMLVideoElement,
    source: SourceOptions,
    options?: { slotId?: string; decoderMode?: DecoderMode; fitMode?: VideoFitMode; decoderAssets?: DecoderAssetOptions }
  ): MonitorSlot {
    const slotId = options?.slotId ?? `slot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // Unbind existing slot if any
    if (globalSlots.has(slotId)) {
      const existing = globalSlots.get(slotId)!;
      existing.destroy();
      globalSlots.delete(slotId);
    }

    const slot = new MonitorSlot({
      slotId,
      video,
      source,
      decoderMode: options?.decoderMode ?? globalDecoderMode,
      fitMode: options?.fitMode ?? globalFitMode,
      autoStart: globalAutoStart,
      decoderAssets: options?.decoderAssets ?? globalDecoderAssets,
      transportHub: globalTransportHub,
      decoderHub: globalDecoderHub,
    });

    globalSlots.set(slotId, slot);
    return slot;
  }

  /** Start all bound slots */
  static connect(): void {
    for (const slot of globalSlots.values()) {
      slot.start();
    }
  }

  /** Pause all slots */
  static pause(): void {
    for (const slot of globalSlots.values()) {
      slot.pause();
    }
  }

  /** Resume all slots (same as connect) */
  static resume(): void {
    MonitorWall.connect();
  }

  /** Remove all slots and stop decoding */
  static clear(): void {
    for (const slot of globalSlots.values()) {
      slot.destroy();
    }
    globalSlots.clear();
  }

  /** Set global fit mode for all slots */
  static setFitMode(mode: VideoFitMode): void {
    globalFitMode = mode;
    for (const slot of globalSlots.values()) {
      slot.setFitMode(mode);
    }
  }

  /** Configure global options */
  static configure(options: MonitorWallOptions): void {
    if (options.capacity !== undefined) { /* capacity check can be added */ }
    if (options.decoderMode !== undefined) globalDecoderMode = options.decoderMode;
    if (options.fitMode !== undefined) MonitorWall.setFitMode(options.fitMode);
    if (options.autoStart !== undefined) globalAutoStart = options.autoStart;
    if (options.decoder !== undefined) globalDecoderAssets = options.decoder;
  }

  /** Get a slot by ID */
  static getSlot(slotId: string): MonitorSlot | undefined {
    return globalSlots.get(slotId);
  }

  /** Get all slot IDs */
  static getSlotIds(): string[] {
    return [...globalSlots.keys()];
  }

  /** Get total number of slots */
  static get slotCount(): number {
    return globalSlots.size;
  }
}
