import MultiSlotRenderWorker from '../workers/multi-slot-render.worker?worker&inline';
import type { RenderProfile, SlotId, SlotRect, VideoFitMode } from '@core/wall-types';
import type { VideoConfig } from '@shared/media';
import type { MultiSlotRenderWorkerInbound, MultiSlotRenderWorkerOutbound } from './MultiSlotRenderProtocol';

/** 主线程代理
 * 持有原画布的 OffscreenCanvas 句柄 —— 在主线程用
 * 充当主线程 → worker 的消息 + 帧投递员
 * */
export class MultiSlotRendererProxy {
  readonly backend = 'offscreen-worker' as const;

  private readonly worker: Worker; // 子线程实例
  private readonly pendingFrames = new Map<SlotId, VideoFrame>(); // 最新一帧数据
  private readonly inFlightSlots = new Set<SlotId>();  // 渲染中的帧队列
  private flushScheduled = false; // 浏览器一帧渲染标识
  private disposed = false; // 卸载标识

  constructor(canvas: HTMLCanvasElement, fitMode: VideoFitMode = 'contain') {
    const offscreenCanvas = canvas.transferControlToOffscreen(); // offscreenCanvas句柄
    this.worker = new MultiSlotRenderWorker();
    this.worker.onmessage = (event: MessageEvent<MultiSlotRenderWorkerOutbound>) => {
      if (event.data.type === 'frameConsumed') { // 消费完一帧后回调，并从队列中移除
        this.inFlightSlots.delete(event.data.slotId);
        this.scheduleFrameFlush();
      } else if (event.data.type === 'error') {
        console.error('[wall] renderer worker failed', event.data.message);
      }
    };
    this.worker.onerror = (event) => console.error('[wall] renderer worker error', event.message);
    // 移交所有权，由子线程接管offscreenCanvas
    this.worker.postMessage({ type: 'init', canvas: offscreenCanvas, fitMode } satisfies MultiSlotRenderWorkerInbound, [offscreenCanvas]);
  }

  // 画布大小变化
  resize(size: { width: number; height: number }): void {
    this.post({
      type: 'resize',
      width: Math.max(0, size.width),
      height: Math.max(0, size.height),
      pixelRatio: getDevicePixelRatio(),
    });
  }

  // 设置画布布局-栅格布局
  setLayout(layout: Map<SlotId, SlotRect>): void {
    this.post({ type: 'setLayout', layout: [...layout] });
  }

  // 设置每个圆角
  setBorderRadius(radius: number): void {
    this.post({ type: 'setBorderRadius', radius: Math.max(0, radius) });
  }

  // 设置视频平铺方式
  setFitMode(mode: VideoFitMode): void {
    this.post({ type: 'setFitMode', mode });
  }

  // 全屏渲染
  setFocusedSlot(slotId?: SlotId): void {
    this.post({ type: 'setFocusedSlot', slotId });
  }

  // 画质与优先级控制阀
  setSlotRenderPolicy(slotId: SlotId, policy: { profile?: RenderProfile; priority?: number }): void {
    this.post({ type: 'setSlotRenderPolicy', slotId, ...policy });
  }

  // 设置当前通道视频帧参数
  setVideoConfig(slotId: SlotId, config: VideoConfig): void {
    this.post({ type: 'setVideoConfig', slotId, config });
  }

  // 提交最新的VideoFrame
  submitFrame(slotId: SlotId, frame: VideoFrame): void {
    if (this.disposed) {
      // 是否GPU内存
      frame.close();
      return;
    }
    this.pendingFrames.get(slotId)?.close(); // 释放前一帧VideoFrame资源
    this.pendingFrames.set(slotId, frame);
    this.scheduleFrameFlush();
  }

  // 通道移除
  removeSlot(slotId: SlotId): void {
    this.pendingFrames.get(slotId)?.close();
    this.pendingFrames.delete(slotId);
    this.inFlightSlots.delete(slotId);
    this.post({ type: 'removeSlot', slotId });
  }

  loseContextForTesting(): boolean {
    this.post({ type: 'debugLoseContext' });
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const frame of this.pendingFrames.values()) frame.close();
    this.pendingFrames.clear();
    this.inFlightSlots.clear();
    try {
      this.worker.postMessage({ type: 'dispose' } satisfies MultiSlotRenderWorkerInbound);
    } catch {
      this.worker.terminate(); // 释放子线程资源
    }
  }

  private post(message: Exclude<MultiSlotRenderWorkerInbound, { type: 'init' }>, transfer?: Transferable[]): void {
    if (this.disposed) return;
    this.worker.postMessage(message, transfer ?? []);
  }

  /**
   * 把 pendingFrames 里堆积的最新一帧,投递到渲染 worker。
   * 三层节流叠加,避免慢 worker 导致主线程内存爆炸:
   *   1. RAF 节流    —— 一帧内多次 submitFrame 只真正投递一次,与屏幕刷新对齐。
   *   2. pendingFrames —— 每个 slot 只保留最新一帧,旧帧在 submitFrame 时已 close。
   *   3. inFlightSlots —— 每个 slot 同时只允许一帧在飞,worker ack 后才能投下一帧。
   *      投递后通过 transfer list 把 VideoFrame 的 GPU 所有权移交 worker,零拷贝。
   */
  private scheduleFrameFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    requestAnimationFrame(() => {
      this.flushScheduled = false;
      if (this.disposed) return;
      for (const [slotId, frame] of this.pendingFrames) {
        if (this.inFlightSlots.has(slotId)) continue;
        this.pendingFrames.delete(slotId);
        try {
          // 把 VideoFrame 的 GPU 所有权移交 worker:零拷贝跨线程。
          // 此后主线程再也不能使用 frame,必须等 worker ack 或主动 close 释放。
          this.worker.postMessage({ type: 'submitFrame', slotId, frame } satisfies MultiSlotRenderWorkerInbound, [frame]);
          this.inFlightSlots.add(slotId);
        } catch (error) {
          frame.close();
          console.error('[wall] failed to transfer video frame to renderer worker', error);
        }
      }
    });
  }
}

function getDevicePixelRatio(): number {
  return Math.min(window.devicePixelRatio || 1, 2);
}
