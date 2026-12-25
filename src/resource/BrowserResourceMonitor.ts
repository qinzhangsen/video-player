import type { BrowserResourceSnapshot } from './resource-types';

interface PerformanceWithMemory extends Performance {
  memory?: {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
  };
  measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }>;
}

/** 采集一次浏览器级别的 JS Heap、长任务和主线程事件循环延迟。 */
export class BrowserResourceMonitor {
  private readonly performance = globalThis.performance as PerformanceWithMemory;
  private readonly longTasks: { count: number; worstMs: number } = { count: 0, worstMs: 0 };
  private observer: PerformanceObserver | null = null;
  private eventLoopTimer: ReturnType<typeof setTimeout> | null = null;
  private eventLoopLagMs = 0;
  private userAgentMemoryBytes: number | undefined;

  start(): void {
    if (this.observer || typeof PerformanceObserver === 'undefined') {
      // 长任务 API 不可用时仍启动事件循环探针，保留主线程延迟这一项观测。
      this.startEventLoopProbe();
      return;
    }
    try {
      this.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          // longtask 只在浏览器支持该 PerformanceObserver 类型时可用。
          this.longTasks.count += 1;
          this.longTasks.worstMs = Math.max(this.longTasks.worstMs, entry.duration);
        }
      });
      // 不重放本次监控开始前的长任务，否则页面初始化可能导致首路被拒绝。
      this.observer.observe({ type: 'longtask' });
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
    this.longTasks.count = this.longTasks.worstMs = this.eventLoopLagMs = 0;
  }

  sample(): BrowserResourceSnapshot {
    const memory = this.performance.memory;
    const snapshot: BrowserResourceSnapshot = {
      sampledAt: this.performance.now(),
      // Chrome 的 performance.memory 是 V8 JS Heap 指标，不包含视频解码器或 GPU 进程显存。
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
        // count/worstMs 是从上次 sample() 后观察到的值；lagMs 是最近一次定时探针结果。
        lagMs: this.eventLoopLagMs,
        longTaskCount: this.longTasks.count,
        worstLongTaskMs: this.longTasks.worstMs,
      },
    };
    // 计数只覆盖上次采样以来的区间，避免历史长任务的累计值持续影响当前判断。
    this.longTasks.count = 0;
    this.longTasks.worstMs = 0;
    void this.sampleUserAgentMemory();
    return snapshot;
  }

  private startEventLoopProbe(): void {
    if (this.eventLoopTimer !== null) return;
    // 用短周期定时器观察主线程是否能按时运行；浏览器节流也可能增加该延迟。
    const expectedAt = this.performance.now() + 250;
    this.eventLoopTimer = setTimeout(() => {
      this.eventLoopTimer = null;
      // 超出预期的定时延迟可粗略反映主线程压力，但不是 CPU 使用率读数。
      this.eventLoopLagMs = Math.max(0, this.performance.now() - expectedAt);
      this.startEventLoopProbe();
    }, 250);
  }

  private async sampleUserAgentMemory(): Promise<void> {
    const sample = this.performance.measureUserAgentSpecificMemory;
    if (!sample) return;
    try {
      // 这是异步、可选的浏览器内存估算值；权限或跨源隔离不满足时会不可用。
      const result = await sample.call(this.performance);
      if (Number.isFinite(result.bytes)) this.userAgentMemoryBytes = result.bytes;
    } catch {
      // 此 API 可能要求跨源隔离；浏览器也没有可靠接口读取 GPU 进程的内存占用。
    }
  }
}
