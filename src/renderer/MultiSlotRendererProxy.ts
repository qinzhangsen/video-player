import MultiSlotRenderWorker from '../workers/multi-slot-render.worker?worker&inline';
import type { RenderProfile, SlotId, SlotRect, VideoFitMode } from '@core/wall-types';
import type { VideoConfig } from '@shared/media';
import type { MultiSlotRenderWorkerInbound, MultiSlotRenderWorkerOutbound } from './MultiSlotRenderProtocol';

/** Main-thread command proxy for the single OffscreenCanvas WebGL renderer. */
export class MultiSlotRendererProxy {
  readonly backend = 'offscreen-worker' as const;

  private readonly worker: Worker;
  private readonly pendingFrames = new Map<SlotId, VideoFrame>();
  private readonly inFlightSlots = new Set<SlotId>();
  private flushScheduled = false;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, fitMode: VideoFitMode = 'contain') {
    const offscreenCanvas = canvas.transferControlToOffscreen();
    this.worker = new MultiSlotRenderWorker();
    this.worker.onmessage = (event: MessageEvent<MultiSlotRenderWorkerOutbound>) => {
      if (event.data.type === 'frameConsumed') {
        this.inFlightSlots.delete(event.data.slotId);
        this.scheduleFrameFlush();
      } else if (event.data.type === 'error') {
        console.error('[wall] renderer worker failed', event.data.message);
      }
    };
    this.worker.onerror = (event) => console.error('[wall] renderer worker error', event.message);
    this.worker.postMessage({ type: 'init', canvas: offscreenCanvas, fitMode } satisfies MultiSlotRenderWorkerInbound, [offscreenCanvas]);
  }

  resize(size: { width: number; height: number }): void {
    this.post({
      type: 'resize',
      width: Math.max(0, size.width),
      height: Math.max(0, size.height),
      pixelRatio: getDevicePixelRatio(),
    });
  }

  setLayout(layout: Map<SlotId, SlotRect>): void {
    this.post({ type: 'setLayout', layout: [...layout] });
  }

  setBorderRadius(radius: number): void {
    this.post({ type: 'setBorderRadius', radius: Math.max(0, radius) });
  }

  setFitMode(mode: VideoFitMode): void {
    this.post({ type: 'setFitMode', mode });
  }

  setFocusedSlot(slotId?: SlotId): void {
    this.post({ type: 'setFocusedSlot', slotId });
  }

  setSlotRenderPolicy(slotId: SlotId, policy: { profile?: RenderProfile; priority?: number }): void {
    this.post({ type: 'setSlotRenderPolicy', slotId, ...policy });
  }

  setVideoConfig(slotId: SlotId, config: VideoConfig): void {
    this.post({ type: 'setVideoConfig', slotId, config });
  }

  submitFrame(slotId: SlotId, frame: VideoFrame): void {
    if (this.disposed) {
      frame.close();
      return;
    }
    this.pendingFrames.get(slotId)?.close();
    this.pendingFrames.set(slotId, frame);
    this.scheduleFrameFlush();
  }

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
      this.worker.terminate();
    }
  }

  private post(message: Exclude<MultiSlotRenderWorkerInbound, { type: 'init' }>, transfer?: Transferable[]): void {
    if (this.disposed) return;
    this.worker.postMessage(message, transfer ?? []);
  }

  /**
    保持主线程到Worker的路径限定为一个队列和一个
    *飞行帧每个插槽。工人承认所有权之前
    *后续帧传输，所以慢上传不能创建
    *无界postMessage队列。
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
