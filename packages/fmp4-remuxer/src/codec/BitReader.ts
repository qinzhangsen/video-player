/**
 * 用于解析编码相关数据（如 SPS）的位读取器。
 * 大端序，最高有效位优先。
 */
// SPS 是按位编码的，使用 MSB 顺序读取可以避免手工移位造成边界错误。

export class BitReader {
  private view: DataView;
  private bitsAvail: number;

  constructor(buffer: ArrayBufferLike, byteOffset = 0, byteLength?: number) {
    // 转换为 ArrayBuffer 供 DataView 使用；这里不会跨线程共享，
    // 因此调用方传入 SAB 时的类型放宽不会带来问题。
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
