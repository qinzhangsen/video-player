/**
 * Annex-B / length-prefixed NALU conversion utilities.
 *
 * Annex-B: [0x00 0x00 0x00 0x01] [nalu bytes] [0x00 0x00 0x00 0x01] [nalu bytes] ...
 * Length-prefixed (ISO BMFF): [lengthSize] [nalu bytes] [lengthSize] [nalu bytes] ...
 *
 * WebCodecs VideoDecoder accepts Annex-B (description contains SPS/PPS in length-prefixed).
 */
// 该工具覆盖 Annex-B 与长度前缀两种 NALU 表示，供边界转换和格式校验使用。

import { ANNEX_B_START_CODE_3, ANNEX_B_START_CODE_4 } from './nalu';

export type LengthSize = 1 | 2 | 4;

/**
 * Locate all NALU start codes in an Annex-B byte stream.
 * Returns offsets where [0x00 0x00 0x00 0x01] or [0x00 0x00 0x01] begin,
 * and the start code length (3 or 4).
 */
export function findAnnexBNaluStartOffsets(data: Uint8Array): Array<{ offset: number; startCodeLen: 3 | 4 }> {
  const result: Array<{ offset: number; startCodeLen: 3 | 4 }> = [];
  const len = data.length;
  let i = 0;
  while (i < len - 2) {
    if (data[i] === 0 && data[i + 1] === 0) {
      if (data[i + 2] === 1) {
        result.push({ offset: i, startCodeLen: 3 });
        i += 3;
        continue;
      }
      if (data[i + 2] === 0 && i + 3 < len && data[i + 3] === 1) {
        result.push({ offset: i, startCodeLen: 4 });
        i += 4;
        continue;
      }
    }
    i++;
  }
  return result;
}

/**
 * Split an Annex-B byte stream into individual NALUs (without start codes).
 */
export function splitAnnexB(data: Uint8Array): Uint8Array[] {
  const offsets = findAnnexBNaluStartOffsets(data);
  if (offsets.length === 0) return [];
  const nalus: Uint8Array[] = [];
  for (let idx = 0; idx < offsets.length; idx++) {
    const cur = offsets[idx]!;
    const start = cur.offset + cur.startCodeLen;
    const end = idx + 1 < offsets.length ? offsets[idx + 1]!.offset : data.length;
    if (end > start) {
      nalus.push(data.subarray(start, end));
    }
  }
  return nalus;
}

/**
 * Convert length-prefixed NALU array to a single Annex-B byte stream.
 * `lengthSize` is informational; we always emit 4-byte start codes for WebCodecs compatibility.
 */
export function lengthToAnnexB(nalus: Uint8Array[], _lengthSize: LengthSize = 4): Uint8Array {
  let total = 0;
  for (const n of nalus) total += 4 + n.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const n of nalus) {
    out.set(ANNEX_B_START_CODE_4, offset);
    offset += 4;
    out.set(n, offset);
    offset += n.length;
  }
  return out;
}

/**
 * Convert length-prefixed buffer (single NALU) to Annex-B buffer.
 */
export function lengthSizeBufferToAnnexB(buffer: Uint8Array, lengthSize: LengthSize): Uint8Array {
  const startCode = lengthSize === 4 ? ANNEX_B_START_CODE_4 : ANNEX_B_START_CODE_3;
  const out = new Uint8Array(startCode.length + buffer.length);
  out.set(startCode, 0);
  out.set(buffer, startCode.length);
  return out;
}

/**
 * Wrap an existing Annex-B buffer with start codes between known NALU boundaries.
 * No-op for input already in Annex-B.
 */
export function isAnnexB(data: Uint8Array): boolean {
  if (data.length < 3) return false;
  return data[0] === 0 && data[1] === 0 && (data[2] === 1 || data[2] === 0);
}

/**
 * Build a concatenated Annex-B buffer from an array of NALU buffers (each already with start code or bare).
 * If `prefixed` is true, each input is treated as length-prefixed and re-prefixed.
 */
export function buildAnnexB(nalus: Uint8Array[], lengthSize: LengthSize = 4): Uint8Array {
  return lengthToAnnexB(nalus, lengthSize);
}
