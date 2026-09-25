import type { SeiMessage } from '../demux/types.js';

/** 解析一个 SEI NALU 内的全部 payload，而不是只返回首个 payload。 */
export function parseSeiMessages(
  nalu: Uint8Array,
  pts: number,
  codec: 'h264' | 'h265',
): SeiMessage[] {
  const headerSize = codec === 'h264' ? 1 : 2;
  if (nalu.byteLength <= headerSize) return [];
  const rbsp = ebspToRbsp(nalu.subarray(headerSize));
  const messages: SeiMessage[] = [];
  let offset = 0;
  while (offset < rbsp.byteLength) {
    // rbsp_trailing_bits，在字节对齐的 SEI 中通常是单独的 0x80。
    if (rbsp[offset] === 0x80 && offset === rbsp.byteLength - 1) break;
    const type = readExtendedValue(rbsp, offset);
    if (!type) break;
    offset = type.next;
    const size = readExtendedValue(rbsp, offset);
    if (!size) break;
    offset = size.next;
    if (offset + size.value > rbsp.byteLength) break;
    const payload = rbsp.subarray(offset, offset + size.value);
    const message: SeiMessage = {
      type: type.value,
      size: size.value,
      payload,
      pts,
      codec,
    };
    if (type.value === 5 && payload.byteLength >= 16) {
      message.uuid = payload.subarray(0, 16);
      message.userData = payload.subarray(16);
    }
    messages.push(message);
    offset += size.value;
  }
  return messages;
}

function readExtendedValue(data: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let cursor = offset;
  while (cursor < data.byteLength && data[cursor] === 0xff) {
    value += 255;
    cursor += 1;
  }
  if (cursor >= data.byteLength) return null;
  value += data[cursor]!;
  return { value, next: cursor + 1 };
}

function ebspToRbsp(data: Uint8Array): Uint8Array {
  const result = new Uint8Array(data.byteLength);
  let length = 0;
  let zeroCount = 0;
  for (const byte of data) {
    if (zeroCount >= 2 && byte === 0x03) {
      zeroCount = 0;
      continue;
    }
    result[length++] = byte;
    zeroCount = byte === 0 ? zeroCount + 1 : 0;
  }
  return result.subarray(0, length);
}
