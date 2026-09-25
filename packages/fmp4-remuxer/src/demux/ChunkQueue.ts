/**
 * 面向流式容器解析的只读字节队列。
 * 网络分片只入队，不在每次 feed 时复制全部历史残片；只有跨分片读取一个完整
 * FLV Tag body 时才分配目标缓冲区。
 */
export class ChunkQueue {
  private chunks: Uint8Array[] = [];
  private firstOffset = 0;
  private length = 0;

  get byteLength(): number {
    return this.length;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.byteLength;
  }

  clear(): void {
    this.chunks = [];
    this.firstOffset = 0;
    this.length = 0;
  }

  peekUint8(offset = 0): number {
    if (offset < 0 || offset >= this.length) throw new RangeError('ChunkQueue: offset out of range');
    let remaining = offset;
    for (let index = 0; index < this.chunks.length; index += 1) {
      const chunk = this.chunks[index]!;
      const start = index === 0 ? this.firstOffset : 0;
      const available = chunk.byteLength - start;
      if (remaining < available) return chunk[start + remaining]!;
      remaining -= available;
    }
    throw new RangeError('ChunkQueue: offset out of range');
  }

  peekUint24BE(offset = 0): number {
    return (this.peekUint8(offset) << 16)
      | (this.peekUint8(offset + 1) << 8)
      | this.peekUint8(offset + 2);
  }

  peekUint32BE(offset = 0): number {
    return (
      this.peekUint8(offset) * 0x1000000
      + (this.peekUint8(offset + 1) << 16)
      + (this.peekUint8(offset + 2) << 8)
      + this.peekUint8(offset + 3)
    ) >>> 0;
  }

  read(length: number): Uint8Array {
    if (length < 0 || length > this.length) throw new RangeError('ChunkQueue: insufficient data');
    const first = this.chunks[0];
    if (first && this.firstOffset + length <= first.byteLength) {
      const view = first.subarray(this.firstOffset, this.firstOffset + length);
      this.skip(length);
      return view;
    }
    const output = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) output[index] = this.peekUint8(index);
    this.skip(length);
    return output;
  }

  skip(length: number): void {
    if (length < 0 || length > this.length) throw new RangeError('ChunkQueue: insufficient data');
    let remaining = length;
    while (remaining > 0) {
      const first = this.chunks[0]!;
      const available = first.byteLength - this.firstOffset;
      if (remaining < available) {
        this.firstOffset += remaining;
        this.length -= remaining;
        return;
      }
      remaining -= available;
      this.length -= available;
      this.chunks.shift();
      this.firstOffset = 0;
    }
  }
}
