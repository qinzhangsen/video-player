import type { BrowserResourceSnapshot } from './resource-types';

interface PerformanceWithMemory extends Performance {
  memory?: {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
  };
  measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }>;
}

export class BrowserResourceMonitor {
  private readonly performance = globalThis.performance as PerformanceWithMemory;
  private readonly longTasks: { count: number; worstMs: number } = { count: 0, worstMs: 0 };
  private observer: PerformanceObserver | null = null;
  private eventLoopTimer: ReturnType<typeof setTimeout> | null = null;
  private eventLoopLagMs = 0;
  private userAgentMemoryBytes: number | undefined;

  start(): void {
    if (this.observer || typeof PerformanceObserver === 'undefined') {
      this.startEventLoopProbe();
      return;
    }
    try {
      this.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          this.longTasks.count += 1;
          this.longTasks.worstMs = Math.max(this.longTasks.worstMs, entry.duration);
        }
      });
      this.observer.observe({ type: 'longtask', buffered: true });
    } catch {
      this.observer = null;
    }
    this.startEventLoopProbe();
  }

  stop(): void {
    this.observer?.disconnect();
    this.observer = null;
    if (this.eventLoopTimer !== null) clearTimeout(this.eventLoopTimer);
    this.eventLoopTimer = null;
  }

  sample(): BrowserResourceSnapshot {
    const memory = this.performance.memory;
    const snapshot: BrowserResourceSnapshot = {
      sampledAt: this.performance.now(),
      jsHeap: memory && memory.jsHeapSizeLimit > 0
        ? {
            usedBytes: memory.usedJSHeapSize,
            totalBytes: memory.totalJSHeapSize,
            limitBytes: memory.jsHeapSizeLimit,
            usedRatio: memory.usedJSHeapSize / memory.jsHeapSizeLimit,
          }
        : undefined,
      userAgentMemoryBytes: this.userAgentMemoryBytes,
      eventLoop: {
        lagMs: this.eventLoopLagMs,
        longTaskCount: this.longTasks.count,
        worstLongTaskMs: this.longTasks.worstMs,
      },
    };
    this.longTasks.count = 0;
    this.longTasks.worstMs = 0;
    void this.sampleUserAgentMemory();
    return snapshot;
  }

  private startEventLoopProbe(): void {
    if (this.eventLoopTimer !== null) return;
    const expectedAt = this.performance.now() + 250;
    this.eventLoopTimer = setTimeout(() => {
      this.eventLoopTimer = null;
      this.eventLoopLagMs = Math.max(0, this.performance.now() - expectedAt);
      this.startEventLoopProbe();
    }, 250);
  }

  private async sampleUserAgentMemory(): Promise<void> {
    const sample = this.performance.measureUserAgentSpecificMemory;
    if (!sample) return;
    try {
      const result = await sample.call(this.performance);
      if (Number.isFinite(result.bytes)) this.userAgentMemoryBytes = result.bytes;
    } catch {
      // The API may require cross-origin isolation or be disabled by the browser.
    }
  }
}
