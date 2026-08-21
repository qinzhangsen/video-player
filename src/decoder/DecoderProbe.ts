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
    console.log(`[DecoderProbe] HW probe: codec=${config.codec} ${config.codedWidth}x${config.codedHeight} supported=${r.supported}`, r.config);
  } catch (e) {
    console.warn('[DecoderProbe] HW probe threw:', e);
    hw = false;
  }
  try {
    const r = await VideoDecoder.isConfigSupported(swConfig);
    sw = r.supported === true;
    console.log(`[DecoderProbe] SW probe: codec=${config.codec} ${config.codedWidth}x${config.codedHeight} supported=${r.supported}`, r.config);
  } catch (e) {
    console.warn('[DecoderProbe] SW probe threw:', e);
    sw = false;
  }
  return { hw, sw };
}

export async function chooseBackend(config: VideoConfig, prefer: DecoderBackend = 'webcodecs-hw'): Promise<DecoderBackend> {
  const r = await probeConfigSupport(config);
  if (prefer === 'webcodecs-hw' && r.hw) return 'webcodecs-hw';
  if (r.sw) return 'webcodecs-sw';
  throw new Error(`No decoder backend supports codec ${config.codec} ${config.codedWidth}x${config.codedHeight}`);
}