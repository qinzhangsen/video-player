/**
 * AVC / HEVC NALU 的 Annex-B 字节流工具。
 *
 * WebCodecs VideoDecoder 接受 Annex-B（description 中的 SPS/PPS 使用长度前缀格式）；
 * FLV 解复用器有时会直接输出 Annex-B 格式的序列头，因此需要一个小型解析器提取独立 NALU。
 *
 * 仅暴露当前路径下被实际使用的 split / isAnnexB;其余工具(长度前缀↔Annex-B 双向转换)
 * 在引入 WebCodecs↔WASM 桥接或 H.264 RTP 解复用时再加,避免在公共包中堆死代码。
 */
import { ANNEX_B_START_CODE_3, ANNEX_B_START_CODE_4 } from './nalu.js';

const ANNEX_B_START_CODE_MIN_LEN = 3;

/**
 * 定位 Annex-B 字节流中的所有 NALU 起始码。
 * 返回 [0x00 0x00 0x00 0x01] 或 [0x00 0x00 0x01] 的起始偏移，
 * 以及起始码长度（3 或 4）。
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
 * 将 Annex-B 字节流拆分为独立 NALU（不包含起始码）。
 * 如果不存在起始码，则返回空数组。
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
 * 检测缓冲区是否以 Annex-B 起始码（3 或 4 字节）开头。
 */
export function isAnnexB(data: Uint8Array): boolean {
  if (data.length < ANNEX_B_START_CODE_MIN_LEN) return false;
  return data[0] === 0 && data[1] === 0 && (data[2] === 1 || (data[2] === 0 && data[3] === 1));
}

// ANNEX_B_START_CODE_* 在 codec/nalu.ts 中仍导出,供未来的 Annex-B 写出工具复用。
export { ANNEX_B_START_CODE_3, ANNEX_B_START_CODE_4 };
