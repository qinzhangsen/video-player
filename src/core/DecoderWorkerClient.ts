/**
 * Main-thread side of the decoder Worker.
 * For MVP we keep one decoder instance per client; later we can multiplex slots in one worker.
 */

import DecoderWorker from '../workers/decoder.worker?worker';
import type {
  DecoderWorkerInbound,
  DecoderWorkerOutbound,
} from '@shared/messages';
import type { VideoConfig, VideoPacket } from '@shared/media';
import type { DecoderMode } from '@decoder/IDecoder';

export interface DecoderWorkerHandlers {
  onConfigured?: (backend: 'webcodecs-hw' | 'webcodecs-sw' | 'wasm-ffmpeg') => void;
  onFrame?: (frame: VideoFrame, pts: number, dur: number) => void;
  onStats?: (info: { fps: number; dropped: number; decodeLatencyMs: number }) => void;
  onError?: (err: { code: string; fatal: boolean; message: string }) => void;
}

export class DecoderWorkerClient {
  private worker: Worker;
  private slotId: string;
  private handlers: DecoderWorkerHandlers;

  constructor(slotId: string, handlers: DecoderWorkerHandlers) {
    this.slotId = slotId;
    this.handlers = handlers;
    this.worker = new DecoderWorker();
    this.worker.onmessage = (e: MessageEvent<DecoderWorkerOutbound>) => {
      const msg = e.data;
      if (msg.slotId !== this.slotId) return;
      switch (msg.type) {
        case 'configured':
          this.handlers.onConfigured?.(msg.backend);
          break;
        case 'frame':
          this.handlers.onFrame?.(msg.frame, msg.pts, msg.dur);
          break;
        case 'stats':
          this.handlers.onStats?.({
            fps: msg.fps,
            dropped: msg.dropped,
            decodeLatencyMs: msg.decodeLatencyMs,
          });
          break;
        case 'error':
          this.handlers.onError?.({
            code: msg.code,
            fatal: msg.fatal,
            message: msg.message,
          });
          break;
      }
    };
    this.worker.onerror = (e) => {
      this.handlers.onError?.({
        code: 'WORKER',
        fatal: true,
        message: e.message || 'worker error',
      });
    };
  }

  configure(config: VideoConfig, mode: DecoderMode = 'auto'): void {
    this.send({ type: 'configure', slotId: this.slotId, config, mode });
  }

  decode(packet: VideoPacket): void {
    this.send({ type: 'decode', slotId: this.slotId, packet }, [packet.data]);
  }

  async flush(): Promise<void> {
    this.send({ type: 'flush', slotId: this.slotId });
  }

  reset(): void {
    this.send({ type: 'reset', slotId: this.slotId });
  }

  terminate(): void {
    this.worker.terminate();
  }

  private send(msg: DecoderWorkerInbound, transfer?: Transferable[]): void {
    // 解码包和 VideoFrame 都应走 Transferable，避免高码率流复制整帧数据。
    this.worker.postMessage(msg, transfer ?? []);
  }
}
