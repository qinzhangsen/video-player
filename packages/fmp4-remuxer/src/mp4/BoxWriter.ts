const textEncoder = new TextEncoder();

function assertInteger(value: number, name: string): void {
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new RangeError(`${name} must be a finite integer, got ${value}`);
  }
}

export function u8(value: number): Uint8Array {
  assertInteger(value, 'u8');
  return new Uint8Array([value & 0xff]);
}

export function u16(value: number): Uint8Array {
  assertInteger(value, 'u16');
  return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}

export function u24(value: number): Uint8Array {
  assertInteger(value, 'u24');
  return new Uint8Array([(value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

export function u32(value: number): Uint8Array {
  assertInteger(value, 'u32');
  const result = new Uint8Array(4);
  new DataView(result.buffer).setUint32(0, value >>> 0, false);
  return result;
}

export function i32(value: number): Uint8Array {
  assertInteger(value, 'i32');
  const result = new Uint8Array(4);
  new DataView(result.buffer).setInt32(0, value | 0, false);
  return result;
}

export function u64(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`u64 must be a non-negative safe integer, got ${value}`);
  }
  const result = new Uint8Array(8);
  const view = new DataView(result.buffer);
  view.setUint32(0, Math.floor(value / 0x1_0000_0000), false);
  view.setUint32(4, value >>> 0, false);
  return result;
}

export function fourCC(value: string): Uint8Array {
  if (value.length !== 4) {
    throw new RangeError(`fourCC must contain exactly four characters: ${value}`);
  }
  return textEncoder.encode(value);
}

export function concat(...parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const size = parts.reduce((total, part) => total + part.byteLength, 0);
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

export function box(type: string, ...payloads: ReadonlyArray<Uint8Array>): Uint8Array {
  const payloadSize = payloads.reduce((total, payload) => total + payload.byteLength, 0);
  return concat(u32(8 + payloadSize), fourCC(type), ...payloads);
}

export function fullBox(
  type: string,
  version: number,
  flags: number,
  ...payloads: ReadonlyArray<Uint8Array>
): Uint8Array {
  return box(type, concat(u8(version), u24(flags), ...payloads));
}
