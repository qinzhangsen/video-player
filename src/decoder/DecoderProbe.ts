// 使用 VideoDecoder.isConfigSupported 探测当前浏览器的编解码能力。
import type { VideoConfig } from '../shared/media';
import type { DecoderBackend } from './IDecoder';

/**
 * Probe VideoDecoder.isConfigSupported across HW/SW and codec strings.
 * Used by DecoderManager to choose an appropriate backend.
 */
export async function probeConfigSupport(config: VideoConfig): Promise<{
  hw: boolean;
  sw: boolean;
}> {
  // 硬件和软件分别探测，不能仅凭 VideoDecoder 存在就判断具体编码格式可用。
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

  if (config.description) {
    (base as VideoDecoderConfig & { description?: ArrayBuffer }).description = config.description;
    (swConfig as VideoDecoderConfig & { description?: ArrayBuffer }).description = config.description;
  }

  const hw = await VideoDecoder.isConfigSupported(base)
    .then((r) => r.supported === true)
    .catch(() => false);
  const sw = await VideoDecoder.isConfigSupported(swConfig)
    .then((r) => r.supported === true)
    .catch(() => false);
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
