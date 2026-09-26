/** 共享传输 Worker：按 slotId 路由，并在 Worker 崩溃后重建活动连接。 */
import TransportWorker from '../workers/transport.worker?worker&inline';
import type { TransportWorkerInbound, TransportWorkerOutbound } from '../shared/messages';
import type { SourceOptions } from '../shared/protocol';
import type { TransportWorkerHandlers } from './TransportWorkerClient';
import { ErrorCode, classifyError, isErrorCode } from '../shared/error-code';

const MAX_SLOTS = 64;
const MAX_WORKER_RESTARTS = 3;

export class TransportWorkerHub {
  private static shared: TransportWorkerHub | null = null;
  private worker: Worker | null = null;
  private workerGeneration = 0;
  private restartAttempts = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private handlers = new Map<string, TransportWorkerHandlers>();
  private activeSources = new Map<string, SourceOptions>();

  static instance(): TransportWorkerHub {
    if (!TransportWorkerHub.shared) TransportWorkerHub.shared = new TransportWorkerHub();
    return TransportWorkerHub.shared;
  }

  register(slotId: string, handlers: TransportWorkerHandlers): void {
    if (this.handlers.has(slotId)) throw new Error(`TransportWorkerHub: duplicate slotId '${slotId}'`);
    if (this.handlers.size >= MAX_SLOTS) throw new Error(`TransportWorkerHub: exceeding ${MAX_SLOTS} slots`);
    this.handlers.set(slotId, handlers);
    this.ensureWorker();
  }

  unregister(slotId: string): void {
    this.handlers.delete(slotId);
    this.activeSources.delete(slotId);
    if (this.handlers.size === 0) this.releaseWorker();
  }

  send(msg: TransportWorkerInbound, transfer?: Transferable[]): void {
    if (msg.type === 'init') this.activeSources.set(msg.slotId, msg.opts);
    else if (msg.type === 'close') this.activeSources.delete(msg.slotId);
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
    const worker = new TransportWorker();
    const generation = ++this.workerGeneration;
    this.worker = worker;
    worker.onmessage = (event: MessageEvent<TransportWorkerOutbound>) => {
      if (generation !== this.workerGeneration || this.worker !== worker) return;
      if (event.data.type === 'open') this.restartAttempts = 0;
      this.dispatch(event.data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      this.handleWorkerFailure(worker, event.message || 'transport worker error');
    };
    worker.onmessageerror = () => {
      this.handleWorkerFailure(worker, 'transport worker message could not be deserialized');
    };
    for (const [slotId, opts] of this.activeSources) {
      worker.postMessage({ type: 'init', slotId, opts } satisfies TransportWorkerInbound);
    }
    return worker;
  }

  private handleWorkerFailure(worker: Worker, message: string): void {
    if (this.worker !== worker) return;
    worker.terminate();
    this.worker = null;
    this.workerGeneration += 1;
    const error = {
      code: ErrorCode.WORKER_CRASHED,
      severity: classifyError(ErrorCode.WORKER_CRASHED),
      fatal: true,
      message: `Transport worker crashed: ${message}`,
    } as const;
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

  private dispatch(msg: TransportWorkerOutbound): void {
    const handlers = this.handlers.get(msg.slotId);
    if (!handlers) return;
    switch (msg.type) {
      case 'open': handlers.onOpen?.(); break;
      case 'close': handlers.onClose?.(msg.reason); break;
      case 'mediaBatch':
        try {
          for (const event of msg.events) {
            switch (event.type) {
              case 'rawVideoData':
                handlers.onRawVideoData?.(new Uint8Array(event.data, event.byteOffset, event.byteLength));
                break;
              case 'videoConfig': handlers.onVideoConfig?.(event.config); break;
              case 'audioConfig': handlers.onAudioConfig?.(event.config); break;
              case 'videoPacket': handlers.onVideoPacket?.(event.packet); break;
              case 'audioPacket': handlers.onAudioPacket?.(event.packet); break;
            }
          }
        } finally {
          this.send({ type: 'batchAck', slotId: msg.slotId, batchId: msg.batchId });
        }
        break;
      case 'stats': handlers.onStats?.(msg.stats); break;
      case 'error': {
        const code = isErrorCode(msg.code) ? msg.code : ErrorCode.WORKER_INTERNAL;
        handlers.onError?.({
          code,
          severity: classifyError(code),
          fatal: false,
          message: msg.message,
          detail: isErrorCode(msg.code) ? undefined : { originalCode: msg.code },
        });
        break;
      }
    }
  }
}
