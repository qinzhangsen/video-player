/**
 * Annex-B byte-stream utilities for AVC / HEVC NALUs.
 *
 * WebCodecs VideoDecoder accepts Annex-B (description contains SPS/PPS in
 * length-prefixed form); the FLV demuxer sometimes emits sequence headers
 * already in Annex-B, so we need a tiny parser to recover individual NALUs.
 *
 * 仅暴露当前路径下被实际使用的 split / isAnnexB;其余工具(长度前缀↔Annex-B 双向转换)
 * 在引入 WebCodecs↔WASM 桥接或 H.264 RTP 解复用时再加,避免在公共包中堆死代码。
 */
import { ANNEX_B_START_CODE_3, ANNEX_B_START_CODE_4 } from './nalu';

const ANNEX_B_START_CODE_MIN_LEN = 3;

/**
 * Locate all NALU start codes in an Annex-B byte stream.
 * Returns offsets where [0x00 0x00 0x00 0x01] or [0x00 0x00 0x01] begin,
 * and the start code length (3 or 4).
 */
function findAnnexBNaluStartOffsets(data: Uint8Array): Array<{ offset: number; startCodeLen: 3 | 4 }> {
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
 * Returns an empty array if no start code is present.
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
 * Detect whether a buffer starts with an Annex-B start code (3 or 4 bytes).
 */
export function isAnnexB(data: Uint8Array): boolean {
  if (data.length < ANNEX_B_START_CODE_MIN_LEN) return false;
  return data[0] === 0 && data[1] === 0 && (data[2] === 1 || (data[2] === 0 && data[3] === 1));
}

// ANNEX_B_START_CODE_* 在 codec/nalu.ts 中仍导出,供未来的 Annex-B 写出工具复用。
export { ANNEX_B_START_CODE_3, ANNEX_B_START_CODE_4 };
