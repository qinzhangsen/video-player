/**
 * 简化 API:全局 slot 注册表 + 共享 transport/decoder hub。
 *
 * 变化:
 * - 新增 decoderBackend 选项,允许上层为单个 slot 或全局选择 mse / wasm-ffmpeg / webcodecs-*。
 * - decoderMode 保留为 WebCodecs 管线内部 hw/sw 控制。
 */

import { MonitorSlot } from './MonitorSlot';
import type { SourceOptions, DecoderAssetOptions } from '@shared/protocol';
import type { DecoderMode } from '@decoder/IDecoder';
import type { VideoFitMode } from './wall-types';
import type { RenderBackend } from '@renderer/types';
import { TransportWorkerHub } from './TransportWorkerHub';

export interface MonitorWallOptions {
  capacity?: number;
  decoderMode?: DecoderMode;
  decoderBackend?: RenderBackend | 'auto';
  autoStart?: boolean;
  fitMode?: VideoFitMode;
  decoder?: DecoderAssetOptions;
}

/** Global slot registry for simplified API */
const globalSlots = new Map<string, MonitorSlot>();
const globalTransportHub = new TransportWorkerHub();
let globalFitMode: VideoFitMode = 'contain';
let globalDecoderMode: DecoderMode = 'auto';
let globalDecoderBackend: RenderBackend | 'auto' = 'auto';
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
    options?: {
      slotId?: string;
      decoderMode?: DecoderMode;
      decoderBackend?: RenderBackend | 'auto';
      useVideoRender?: boolean;
      fitMode?: VideoFitMode;
      decoderAssets?: DecoderAssetOptions;
    },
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
      decoderBackend: options?.decoderBackend ?? globalDecoderBackend,
      useVideoRender: options?.useVideoRender,
      fitMode: options?.fitMode ?? globalFitMode,
      autoStart: globalAutoStart,
      decoderAssets: options?.decoderAssets ?? globalDecoderAssets,
      transportHub: globalTransportHub,
    });

    globalSlots.set(slotId, slot);
    return slot;
  }

  /**
   * Bind a canvas element to a slot for decoding.
   *
   * Use this when the render backend is `wasm-ffmpeg` / `webcodecs-hw` / `webcodecs-sw`
   * (canvas-mode pipelines). MSE does not support a canvas target and will throw
   * if used here.
   *
   * @param canvas - The canvas element to draw into
   * @param source - The source to decode
   * @param options - Optional slot configuration
   * @returns The created MonitorSlot
   */
  static bindCanvasChannel(
    canvas: HTMLCanvasElement,
    source: SourceOptions,
    options?: {
      slotId?: string;
      decoderMode?: DecoderMode;
      decoderBackend?: RenderBackend | 'auto';
      fitMode?: VideoFitMode;
      decoderAssets?: DecoderAssetOptions;
    },
  ): MonitorSlot {
    const slotId = options?.slotId ?? `slot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    if (globalSlots.has(slotId)) {
      const existing = globalSlots.get(slotId)!;
      existing.destroy();
      globalSlots.delete(slotId);
    }

    const slot = new MonitorSlot({
      slotId,
      canvas,
      source,
      decoderMode: options?.decoderMode ?? globalDecoderMode,
      decoderBackend: options?.decoderBackend ?? globalDecoderBackend,
      fitMode: options?.fitMode ?? globalFitMode,
      autoStart: globalAutoStart,
      decoderAssets: options?.decoderAssets ?? globalDecoderAssets,
      transportHub: globalTransportHub,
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
    if (options.decoderBackend !== undefined) globalDecoderBackend = options.decoderBackend;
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
