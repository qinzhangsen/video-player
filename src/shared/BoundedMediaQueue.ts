export interface BoundedMediaQueueOptions<T> {
  maxItems?: number;
  maxBytes?: number;
  maxDurationMs?: number;
  measureBytes?: (item: T) => number;
  getTimestamp?: (item: T) => number;
  onEvict?: (item: T) => void;
}

/**
 * 有界媒体队列。超过数量、字节或时间跨度限制时优先淘汰最旧的数据，
 * 符合直播播放“保最新、允许丢旧包”的语义。
 */
export class BoundedMediaQueue<T> {
  private readonly items: T[] = [];
  private bytes = 0;

  constructor(private readonly options: BoundedMediaQueueOptions<T>) {}

  get length(): number { return this.items.length; }
  get byteLength(): number { return this.bytes; }

  push(item: T): number {
    this.items.push(item);
    this.bytes += this.measure(item);
    return this.trim();
  }

  drain(): T[] {
    const result = this.items.splice(0);
    this.bytes = 0;
    return result;
  }

  clear(): void {
    for (const item of this.items) this.options.onEvict?.(item);
    this.items.length = 0;
    this.bytes = 0;
  }

  private trim(): number {
    let evicted = 0;
    while (this.exceedsLimit()) {
      const item = this.items.shift();
      if (item === undefined) break;
      this.bytes = Math.max(0, this.bytes - this.measure(item));
      this.options.onEvict?.(item);
      evicted += 1;
    }
    return evicted;
  }

  private exceedsLimit(): boolean {
    const { maxItems, maxBytes, maxDurationMs, getTimestamp } = this.options;
    if (maxItems !== undefined && this.items.length > maxItems) return true;
    if (maxBytes !== undefined && this.bytes > maxBytes) return true;
    if (maxDurationMs !== undefined && getTimestamp && this.items.length > 1) {
      const first = this.items[0];
      const last = this.items[this.items.length - 1];
      if (first !== undefined && last !== undefined
        && getTimestamp(last) - getTimestamp(first) > maxDurationMs) return true;
    }
    return false;
  }

  private measure(item: T): number {
    return Math.max(0, this.options.measureBytes?.(item) ?? 0);
  }
}
