import type { AmfScriptData, AmfValue } from './types.js';

interface ParsedValue {
  value: AmfValue;
  next: number;
  objectEnd?: boolean;
}

/**
 * 解析 FLV ScriptData 使用的 AMF0。实现覆盖 mpegts.js FLV demuxer 使用的
 * Number、Boolean、String、Object、ECMA Array、Strict Array、Date 和 Long String。
 */
export function parseAmf0ScriptData(data: Uint8Array): AmfScriptData {
  const name = parseValue(data, 0);
  if (typeof name.value !== 'string') throw new TypeError('AMF ScriptData name must be a string');
  const value = parseValue(data, name.next);
  return { [name.value]: value.value };
}

function parseValue(data: Uint8Array, offset: number): ParsedValue {
  ensure(data, offset, 1);
  const type = data[offset]!;
  let cursor = offset + 1;
  switch (type) {
    case 0:
      ensure(data, cursor, 8);
      return { value: view(data).getFloat64(cursor, false), next: cursor + 8 };
    case 1:
      ensure(data, cursor, 1);
      return { value: data[cursor] !== 0, next: cursor + 1 };
    case 2: {
      const parsed = parseString(data, cursor, 2);
      return { value: parsed.value, next: parsed.next };
    }
    case 3:
      return parseObject(data, cursor);
    case 5:
      return { value: null, next: cursor };
    case 6:
      return { value: undefined, next: cursor };
    case 8:
      ensure(data, cursor, 4);
      return parseObject(data, cursor + 4);
    case 9:
      return { value: undefined, next: cursor, objectEnd: true };
    case 10: {
      ensure(data, cursor, 4);
      const count = view(data).getUint32(cursor, false);
      cursor += 4;
      const values: AmfValue[] = [];
      for (let index = 0; index < count; index += 1) {
        const parsed = parseValue(data, cursor);
        values.push(parsed.value);
        cursor = parsed.next;
      }
      return { value: values, next: cursor };
    }
    case 11: {
      ensure(data, cursor, 10);
      const milliseconds = view(data).getFloat64(cursor, false);
      // 后两个字节是已废弃的时区偏移；Date 的时间戳本身已经是 UTC 毫秒。
      return { value: new Date(milliseconds), next: cursor + 10 };
    }
    case 12: {
      const parsed = parseString(data, cursor, 4);
      return { value: parsed.value, next: parsed.next };
    }
    default:
      throw new TypeError(`Unsupported AMF0 value type ${type}`);
  }
}

function parseObject(data: Uint8Array, offset: number): ParsedValue {
  const result: Record<string, AmfValue> = {};
  let cursor = offset;
  while (cursor < data.byteLength) {
    // ObjectEnd 由空名称（UI16=0）和 type=9 组成。
    ensure(data, cursor, 2);
    if (data[cursor] === 0 && data[cursor + 1] === 0) {
      ensure(data, cursor + 2, 1);
      if (data[cursor + 2] === 9) return { value: result, next: cursor + 3 };
    }
    const name = parseString(data, cursor, 2);
    const parsed = parseValue(data, name.next);
    if (parsed.objectEnd) return { value: result, next: parsed.next };
    result[name.value] = parsed.value;
    cursor = parsed.next;
  }
  // 兼容部分摄像头省略 ObjectEnd 的非标准 AMF 数据。
  return { value: result, next: cursor };
}

function parseString(data: Uint8Array, offset: number, lengthBytes: 2 | 4): { value: string; next: number } {
  ensure(data, offset, lengthBytes);
  const length = lengthBytes === 2
    ? view(data).getUint16(offset, false)
    : view(data).getUint32(offset, false);
  const start = offset + lengthBytes;
  ensure(data, start, length);
  return { value: new TextDecoder().decode(data.subarray(start, start + length)), next: start + length };
}

function view(data: Uint8Array): DataView {
  return new DataView(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
}

function ensure(data: Uint8Array, offset: number, length: number): void {
  if (offset < 0 || length < 0 || offset + length > data.byteLength) {
    throw new RangeError('Truncated AMF0 data');
  }
}
