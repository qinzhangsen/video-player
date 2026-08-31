/**
 * AAC ADTS (Audio Data Transport Stream) header parsing.
 * Used to detect AAC packets and derive AudioSpecificConfig.
 *
 * ADTS header is 7 bytes (no CRC) or 9 bytes (with CRC).
 */
// ADTS 解析结果用于剥离 AAC 头部，并补充采样率、声道数和帧时长信息。

export interface AacAdtsFrame {
  sampleRate: number;
  channelConfig: number;
  /** 0 = AAC LC, 1 = HE-AAC, etc. */
  aot: number;
  /** Frame length including header */
  frameLength: number;
  /** Audio data length (frameLength - headerLength) */
  dataLength: number;
  hasCrc: boolean;
}

const SAMPLE_RATE_TABLE: Record<number, number> = {
  0: 96000, 1: 88200, 2: 64000, 3: 48000,
  4: 44100, 5: 32000, 6: 24000, 7: 22050,
  8: 16000, 9: 12000, 10: 11025, 11: 8000,
  12: 7350, 13: 0, 14: 0, 15: 0,
};

const AOT_TABLE: Record<number, number> = {
  1: 1,   // AAC LC
  2: 0,   // AAC Main
  3: 2,   // AAC SSR
  5: 5,   // HE-AAC
  29: 29, // HE-AACv2
};

export function parseAdtsHeader(buf: Uint8Array): AacAdtsFrame | null {
  if (buf.length < 7) return null;
  const b0 = buf[0]!;
  const b1 = buf[1]!;
  const b2 = buf[2]!;
  const b3 = buf[3]!;
  const b4 = buf[4]!;
  const b5 = buf[5]!;
  if (b0 !== 0xff || (b1 & 0xf0) !== 0xf0) return null;
  const aot = ((b1 & 0x08) << 1) | ((b2 & 0xe0) >>> 5);
  const sampleRateIdx = (b2 & 0x3c) >>> 2;
  const channelConfig = ((b2 & 0x01) << 2) | ((b3 & 0xc0) >>> 6);
  const hasCrc = (b1 & 0x01) === 0;
  const frameLength = (((b3 & 0x03) << 11) | (b4 << 3) | ((b5 & 0xe0) >>> 5));
  const headerLength = hasCrc ? 9 : 7;
  if (frameLength < headerLength) return null;
  const sampleRate = SAMPLE_RATE_TABLE[sampleRateIdx] ?? 0;
  return {
    sampleRate,
    channelConfig,
    aot: AOT_TABLE[aot] ?? 1,
    frameLength,
    dataLength: frameLength - headerLength,
    hasCrc,
  };
}

/** Build AudioSpecificConfig (2 bytes for AAC LC). */
export function buildAudioSpecificConfig(aot: number, sampleRate: number, channels: number): ArrayBuffer {
  const sampleRateIdx = Object.entries(SAMPLE_RATE_TABLE).find(([, v]) => v === sampleRate)?.[0];
  if (!sampleRateIdx) throw new Error(`Unsupported sample rate: ${sampleRate}`);
  const sampleRateIdxNum = parseInt(sampleRateIdx, 10);
  const buf = new Uint8Array(2);
  buf[0] = (aot << 3) | ((sampleRateIdxNum >>> 1) & 0x07);
  buf[1] = ((sampleRateIdxNum & 0x01) << 7) | (channels << 3);
  return buf.buffer;
}

/** Strip the ADTS header from an AAC frame buffer. */
export function stripAdtsHeader(frame: Uint8Array): Uint8Array {
  const hdr = parseAdtsHeader(frame);
  if (!hdr) return frame;
  return frame.subarray(hdr.hasCrc ? 9 : 7);
}
