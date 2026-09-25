import type { MediaSegmentInfo } from './types.js';

export class SegmentInfoIndex {
  private readonly segments: MediaSegmentInfo[] = [];

  clear(): void {
    this.segments.length = 0;
  }

  get isEmpty(): boolean {
    return this.segments.length === 0;
  }

  append(info: MediaSegmentInfo): void {
    const index = this.findBeforeIndex(info.originalBeginDts) + 1;
    this.segments.splice(index, 0, info);
  }

  getLastSampleBefore(originalDts: number): MediaSegmentInfo['lastSample'] | null {
    const index = this.findBeforeIndex(originalDts);
    return index >= 0 ? this.segments[index]?.lastSample ?? null : null;
  }

  private findBeforeIndex(originalDts: number): number {
    let low = 0;
    let high = this.segments.length - 1;
    let result = -1;
    while (low <= high) {
      const middle = low + Math.floor((high - low) / 2);
      const segment = this.segments[middle];
      if (segment && segment.originalBeginDts <= originalDts) {
        result = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return result;
  }
}
