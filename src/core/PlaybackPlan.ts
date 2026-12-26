import { isMseFlvProtocol, isRawAnnexBProtocol, type SourceOptions } from '../shared/protocol';
import type { DecoderMode } from '../decoder/IDecoder';
import type { RenderBackend } from '../renderer/types';
import msePlayer from '@hq-video/mse-player';

export type PlaybackTargetKind = 'canvas' | 'video';

export interface PlaybackPlanInput {
  source?: SourceOptions;
  backend: RenderBackend | 'auto';
  decoderMode?: DecoderMode;
  useVideoRender?: boolean;
  supportsMse?: boolean;
  supportsWebCodecs?: boolean;
}

export interface PlaybackPlan {
  backend: RenderBackend;
  targetKind: PlaybackTargetKind;
  /** True when the selected implementation owns network IO (MSE/WebRTC). */
  ownsTransport: boolean;
}

export function supportsMsePlayback(): boolean {
  try {
    return typeof MediaSource !== 'undefined' && msePlayer.isSupported();
  } catch {
    return false;
  }
}

/**
 * Resolve protocol/backend/target once. Both Player and RendererPipelineFactory
 * use this function so target creation and pipeline selection cannot diverge.
 */
export function resolvePlaybackPlan(input: PlaybackPlanInput): PlaybackPlan {
  const source = input.source;
  const requested = input.backend;

  if (source?.protocol === 'mp4') {
    if (requested !== 'auto') {
      throw new Error(`Backend "${requested}" is incompatible with protocol "mp4"`);
    }
    return { backend: 'native-mp4', targetKind: 'video', ownsTransport: true };
  }

  if (source?.protocol === 'webrtc') {
    if (requested !== 'auto' && requested !== 'webrtc') {
      throw new Error(`Backend "${requested}" is incompatible with protocol "webrtc"`);
    }
    return { backend: 'webrtc', targetKind: 'video', ownsTransport: true };
  }

  if (requested === 'webrtc') {
    throw new Error(`Backend "webrtc" requires protocol "webrtc"`);
  }

  if (requested === 'mse') {
    if (source && !isMseFlvProtocol(source.protocol) && !isRawAnnexBProtocol(source.protocol)) {
      throw new Error(`Backend "mse" does not support protocol "${source.protocol}"`);
    }
    return {
      backend: 'mse', targetKind: 'video',
      ownsTransport: !source || isMseFlvProtocol(source.protocol),
    };
  }

  if (requested === 'wasm-ffmpeg' || requested === 'webcodecs-hw' || requested === 'webcodecs-sw') {
    validateDecoderBackend(requested, source);
    const targetKind = requested.startsWith('webcodecs') && input.useVideoRender ? 'video' : 'canvas';
    return { backend: requested, targetKind, ownsTransport: false };
  }

  // Auto selection is deliberately capability-driven and deterministic.
  if (!source) return { backend: 'webcodecs-hw', targetKind: input.useVideoRender ? 'video' : 'canvas', ownsTransport: false };
  if (source.protocol === 'http-flv' && !input.supportsMse) {
    throw new Error('HTTP-FLV requires a supported MSE playback implementation');
  }
  if (isRawAnnexBProtocol(source.protocol)) {
    if (input.supportsMse) return { backend: 'mse', targetKind: 'video', ownsTransport: false };
    throw new Error(`No supported backend for raw protocol "${source.protocol}" without MediaSource`);
  }
  if (isMseFlvProtocol(source.protocol) && input.supportsMse) {
    return { backend: 'mse', targetKind: 'video', ownsTransport: true };
  }
  if (input.supportsWebCodecs) {
    const backend = input.decoderMode === 'software' ? 'webcodecs-sw' : 'webcodecs-hw';
    return { backend, targetKind: input.useVideoRender ? 'video' : 'canvas', ownsTransport: false };
  }
  if (isMseFlvProtocol(source.protocol)) {
    return { backend: 'wasm-ffmpeg', targetKind: 'canvas', ownsTransport: false };
  }
  throw new Error(`No supported backend for protocol "${source.protocol}"`);
}

function validateDecoderBackend(backend: RenderBackend, source?: SourceOptions): void {
  if (!source) return;
  if (isRawAnnexBProtocol(source.protocol)) {
    throw new Error(`Backend "${backend}" does not consume raw Annex-B protocol "${source.protocol}"`);
  }
  if (source.protocol === 'http-flv' && backend !== 'mse') {
    throw new Error(`Backend "${backend}" does not provide HTTP-FLV transport`);
  }
}
