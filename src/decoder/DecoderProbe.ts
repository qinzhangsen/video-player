// 使用 VideoDecoder.isConfigSupported 探测当前浏览器的编解码能力。
import type { VideoConfig } from '../shared/media';
import type { DecoderBackend } from './IDecoder';

/** WebCodecs 渲染同时需要解码器和 VideoFrame，避免只暴露部分 API 的浏览器误选管线。 */
export function supportsWebCodecs(): boolean {
  return typeof VideoDecoder !== 'undefined' && typeof VideoFrame !== 'undefined';
}

/**
 * 针对软硬件后端和不同 codec 字符串探测 VideoDecoder.isConfigSupported。
 * 供 DecoderManager 选择合适的后端。
 */
async function probeConfigSupport(config: VideoConfig): Promise<{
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

export async function chooseBackend(config: VideoConfig, prefer: DecoderBackend = 'webcodecs-hw'): Promise<DecoderBackend> {
  const r = await probeConfigSupport(config);
  if (prefer === 'webcodecs-sw') {
    if (r.sw) return 'webcodecs-sw';
    if (r.hw) return 'webcodecs-hw';
  }
  if (r.hw) return 'webcodecs-hw';
  if (r.sw) return 'webcodecs-sw';
  // 两种后端都不接受精确 codec 配置时，由调用方选择非 WebCodecs 的兜底后端。
  // 某些摄像头会输出非标准 AVC profile/level 字节，FFmpeg 可以解码，
  // 但 Chromium 会在能力探测阶段拒绝。
  throw new Error(`No decoder backend supports codec ${config.codec} ${config.codedWidth}x${config.codedHeight}`);
}
