/**
 * Bit reader for codec-specific data parsing (SPS, etc.).
 * Big-endian, MSB first.
 */
// SPS 是按位编码的，使用 MSB 顺序读取可以避免手工移位造成边界错误。

export class BitReader {
  private view: DataView;
  private bitsAvail: number;

  constructor(buffer: ArrayBufferLike, byteOffset = 0, byteLength?: number) {
    // Cast to ArrayBuffer for DataView — we never share across threads,
    // so SAB widening from callers is benign here.
    this.view = new DataView(buffer as ArrayBuffer, byteOffset, byteLength);
    this.bitsAvail = (byteLength ?? this.view.byteLength) * 8;
  }

  available(): number {
    return this.bitsAvail;
  }

  readU1(): number {
    if (this.bitsAvail < 1) throw new RangeError('BitReader: out of bits');
    const cur = this.view.getUint8(this.view.byteLength - Math.ceil(this.bitsAvail / 8));
    const bitPos = (8 - (this.bitsAvail % 8)) % 8;
    this.bitsAvail--;
    return (cur >>> (7 - bitPos)) & 1;
  }

  readU(bits: number): number {
    if (bits === 0) return 0;
    if (this.bitsAvail < bits) throw new RangeError('BitReader: out of bits');
    let val = 0;
    for (let i = 0; i < bits; i++) {
      val = (val << 1) | this.readU1();
    }
    return val >>> 0;
  }

  readUE(): number {
    let leadingZeros = 0;
    while (this.bitsAvail > 0 && this.readU1() === 0) leadingZeros++;
    if (leadingZeros === 0) return 0;
    return (1 << leadingZeros) - 1 + this.readU(leadingZeros);
  }

  readSE(): number {
    const code = this.readUE();
    return code % 2 === 1 ? (code + 1) / 2 : -(code / 2);
  }

  skip(bits: number): void {
    this.bitsAvail -= bits;
    if (this.bitsAvail < 0) throw new RangeError('BitReader: skip past end');
  }
}
