import type { VideoConfig } from '@shared/media';
import type { DecoderBackend } from './IDecoder';

/**
 * Probe VideoDecoder.isConfigSupported across HW/SW and codec strings.
 * Used by DecoderManager to choose an appropriate backend.
 */
export async function probeConfigSupport(config: VideoConfig): Promise<{
  hw: boolean;
  sw: boolean;
}> {
  const base: VideoDecoderConfig = {
    codec: config.codec,
    codedWidth: config.codedWidth,
    codedHeight: config.codedHeight,
    hardwareAcceleration: 'prefer-hardware',
  };
  const swConfig: VideoDecoderConfig = {
    ...base,
    hardwareAcceleration: 'prefer-software',
  };

  let hw = false;
  let sw = false;

  if (config.description) {
    (base as VideoDecoderConfig & { description?: ArrayBuffer }).description = config.description;
    (swConfig as VideoDecoderConfig & { description?: ArrayBuffer }).description = config.description;
  }

  try {
    const r = await VideoDecoder.isConfigSupported(base);
    hw = r.supported === true;
  } catch {
    hw = false;
  }
  try {
    const r = await VideoDecoder.isConfigSupported(swConfig);
    sw = r.supported === true;
  } catch {
    sw = false;
  }
  return { hw, sw };
}

export async function chooseBackend(config: VideoConfig, _prefer: DecoderBackend = 'webcodecs-hw'): Promise<DecoderBackend> {
  const r = await probeConfigSupport(config);
  if (r.hw) return 'webcodecs-hw';
  if (r.sw) return 'webcodecs-sw';
  // Some browsers (Chromium 151) only expose hardware HEVC and reject
  // prefer-software outright. If neither probe reported supported, fall back
  // to the preferred backend anyway and let the actual decoder instance
  // surface a fatal error if it really can't run.
  throw new Error(`No decoder backend supports codec ${config.codec} ${config.codedWidth}x${config.codedHeight}`);
}