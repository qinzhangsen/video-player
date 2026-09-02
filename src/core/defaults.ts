import type { DecoderMode } from '../decoder/IDecoder';
import type { WallLayoutOptions } from './wall-types';
import type { DecoderAssetOptions } from '../shared/protocol';

export interface NormalizedWallOptions {
  capacity: number;
  decoderMode: DecoderMode;
  autoStart: boolean;
  fitMode: 'contain' | 'stretch';
  gap: number;
  borderRadius: number;
  layout: WallLayoutOptions;
  decoder: DecoderAssetOptions;
}

export const DEFAULT_WALL_OPTIONS: NormalizedWallOptions = {
  capacity: 32,
  decoderMode: 'auto',
  autoStart: true,
  fitMode: 'contain',
  gap: 4,
  borderRadius: 0,
  layout: {},
  decoder: {},
};

export function mergeWallOptions(input: {
  capacity?: number;
  decoderMode?: DecoderMode;
  autoStart?: boolean;
  fitMode?: 'contain' | 'stretch';
  gap?: number;
  borderRadius?: number;
  layout?: WallLayoutOptions;
  decoder?: DecoderAssetOptions;
} = {}): NormalizedWallOptions {
  const layout = { ...DEFAULT_WALL_OPTIONS.layout, ...(input.layout ?? {}) };
  if (input.gap !== undefined) layout.gap = input.gap;
  if (input.borderRadius !== undefined) layout.borderRadius = input.borderRadius;
  return {
    capacity: Math.max(1, Math.floor(input.capacity ?? DEFAULT_WALL_OPTIONS.capacity)),
    decoderMode: input.decoderMode ?? DEFAULT_WALL_OPTIONS.decoderMode,
    autoStart: input.autoStart ?? DEFAULT_WALL_OPTIONS.autoStart,
    fitMode: input.fitMode ?? DEFAULT_WALL_OPTIONS.fitMode,
    gap: Math.max(0, input.gap ?? layout.gap ?? DEFAULT_WALL_OPTIONS.gap),
    borderRadius: Math.max(0, input.borderRadius ?? layout.borderRadius ?? DEFAULT_WALL_OPTIONS.borderRadius),
    layout,
    decoder: { ...DEFAULT_WALL_OPTIONS.decoder, ...(input.decoder ?? {}) },
  };
}

export function resolveElement(target: HTMLElement | string | undefined): HTMLElement | null {
  if (!target) return null;
  if (typeof target !== 'string') return target;
  const element = document.querySelector(target);
  if (!(element instanceof HTMLElement)) throw new Error(`MonitorWall container not found: ${target}`);
  return element;
}
