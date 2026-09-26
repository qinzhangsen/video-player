/** 共享解码 Worker：按 slotId 路由，并在崩溃后重放解码配置。 */
import DecoderWorker from '../workers/decoder.worker?worker&inline';
import type { DecoderWorkerInbound, DecoderWorkerOutbound } from '../shared/messages';
import type { DecoderBackend } from '../decoder/IDecoder';
import type { DecoderWorkerHandlers } from './DecoderWorkerClient';

const MAX_SLOTS = 36;
const MAX_WORKER_RESTARTS = 3;

interface DecoderSlotState {
  video?: Extract<DecoderWorkerInbound, { type: 'configure' }>;
  audio?: Extract<DecoderWorkerInbound, { type: 'configureAudio' }>;
  awaitingKeyframe: boolean;
}

export class DecoderWorkerHub {
  private static shared: DecoderWorkerHub | null = null;
  private worker: Worker | null = null;
  private workerGeneration = 0;
  private restartAttempts = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private handlers = new Map<string, DecoderWorkerHandlers>();
  private slots = new Map<string, DecoderSlotState>();

  static instance(): DecoderWorkerHub {
    if (!DecoderWorkerHub.shared) DecoderWorkerHub.shared = new DecoderWorkerHub();
    return DecoderWorkerHub.shared;
  }

  register(slotId: string, handlers: DecoderWorkerHandlers): void {
    if (this.handlers.has(slotId)) throw new Error(`DecoderWorkerHub: duplicate slotId '${slotId}'`);
    if (this.handlers.size >= MAX_SLOTS) throw new Error(`DecoderWorkerHub: exceeding ${MAX_SLOTS} slots`);
    this.handlers.set(slotId, handlers);
    this.slots.set(slotId, { awaitingKeyframe: false });
    this.ensureWorker();
  }

  unregister(slotId: string): void {
    this.handlers.delete(slotId);
    this.slots.delete(slotId);
    if (this.handlers.size === 0) this.releaseWorker();
  }

  send(msg: DecoderWorkerInbound, transfer?: Transferable[]): void {
    const state = this.slots.get(msg.slotId);
    if (state) {
      if (msg.type === 'configure') state.video = msg;
      else if (msg.type === 'configureAudio') state.audio = msg;
      else if (msg.type === 'reset') {
        state.video = undefined;
        state.audio = undefined;
        state.awaitingKeyframe = false;
      } else if (msg.type === 'close') {
        this.slots.delete(msg.slotId);
      } else if (msg.type === 'decode' && state.awaitingKeyframe) {
        if (!msg.packet.isKeyFrame) return;
        state.awaitingKeyframe = false;
      }
    }

    const worker = this.ensureWorker();
    if (!worker) return;
    try {
      worker.postMessage(msg, transfer ?? []);
    } catch (error) {
      this.handleWorkerFailure(worker, error instanceof Error ? error.message : String(error));
    }
  }

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    if (this.restartTimer !== null || this.handlers.size === 0 || this.restartAttempts >= MAX_WORKER_RESTARTS) return null;
    return this.createWorker();
  }

  private createWorker(): Worker {
    const worker = new DecoderWorker();
    const generation = ++this.workerGeneration;
    this.worker = worker;
    worker.onmessage = (event: MessageEvent<DecoderWorkerOutbound>) => {
      if (generation !== this.workerGeneration || this.worker !== worker) {
        if (event.data.type === 'frame') event.data.frame.close();
        return;
      }
      if (event.data.type === 'configured') this.restartAttempts = 0;
      this.dispatch(event.data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      this.handleWorkerFailure(worker, event.message || 'decoder worker error');
    };
    worker.onmessageerror = () => {
      this.handleWorkerFailure(worker, 'decoder worker message could not be deserialized');
    };
    for (const state of this.slots.values()) {
      if (state.video) worker.postMessage(state.video);
      if (state.audio) worker.postMessage(state.audio);
      state.awaitingKeyframe = Boolean(state.video);
    }
    return worker;
  }

  private handleWorkerFailure(worker: Worker, message: string): void {
    if (this.worker !== worker) return;
    worker.terminate();
    this.worker = null;
    this.workerGeneration += 1;
    for (const state of this.slots.values()) state.awaitingKeyframe = Boolean(state.video);
    const error = { code: 'WORKER', fatal: true, message: `Decoder worker crashed: ${message}` };
    for (const handler of this.handlers.values()) handler.onError?.(error);
    if (this.handlers.size === 0 || this.restartAttempts >= MAX_WORKER_RESTARTS) return;
    this.restartAttempts += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.handlers.size > 0) this.createWorker();
    }, Math.min(250 * 2 ** (this.restartAttempts - 1), 2_000));
  }

  private releaseWorker(): void {
    if (this.restartTimer !== null) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.worker?.terminate();
    this.worker = null;
    this.workerGeneration += 1;
    this.restartAttempts = 0;
  }

  private dispatch(msg: DecoderWorkerOutbound): void {
    const handlers = this.handlers.get(msg.slotId);
    if (!handlers) {
      if (msg.type === 'frame') msg.frame.close();
      return;
    }
    switch (msg.type) {
      case 'configured': handlers.onConfigured?.(msg.backend as DecoderBackend); break;
      case 'frame':
        if (!handlers.onFrame) {
          msg.frame.close();
          break;
        }
        try {
          handlers.onFrame(msg.frame, msg.pts, msg.dur);
        } catch (error) {
          msg.frame.close();
          handlers.onError?.({
            code: 'FRAME_DELIVERY', fatal: false,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        break;
      case 'audioPcm':
        handlers.onAudio?.({
          pts: msg.pts, sampleRate: msg.sampleRate, channels: msg.channels, planes: msg.planes,
        });
        break;
      case 'stats': handlers.onStats?.({ fps: msg.fps, dropped: msg.dropped }); break;
      case 'error': handlers.onError?.({ code: msg.code, fatal: msg.fatal, message: msg.message }); break;
    }
  }
}
