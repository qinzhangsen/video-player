import type { DecoderMode } from '@decoder/IDecoder';
import type { DecoderAssetOptions } from '@shared/protocol';

export interface NormalizedWallOptions {
  capacity: number;
  decoderMode: DecoderMode;
  autoStart: boolean;
  fitMode: 'contain' | 'stretch';
  decoder: DecoderAssetOptions;
}

export const DEFAULT_WALL_OPTIONS: NormalizedWallOptions = {
  capacity: 32,
  decoderMode: 'auto',
  autoStart: true,
  fitMode: 'contain',
  decoder: {},
};

export function mergeWallOptions(input: {
  capacity?: number;
  decoderMode?: DecoderMode;
  autoStart?: boolean;
  fitMode?: 'contain' | 'stretch';
  decoder?: DecoderAssetOptions;
} = {}): NormalizedWallOptions {
  return {
    capacity: Math.max(1, Math.floor(input.capacity ?? DEFAULT_WALL_OPTIONS.capacity)),
    decoderMode: input.decoderMode ?? DEFAULT_WALL_OPTIONS.decoderMode,
    autoStart: input.autoStart ?? DEFAULT_WALL_OPTIONS.autoStart,
    fitMode: input.fitMode ?? DEFAULT_WALL_OPTIONS.fitMode,
    decoder: { ...DEFAULT_WALL_OPTIONS.decoder, ...(input.decoder ?? {}) },
  };
}
