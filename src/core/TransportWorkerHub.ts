/** 共享传输 Worker：按 slotId 路由，并在 Worker 崩溃后重建活动连接。 */
import TransportWorker from '../workers/transport.worker?worker&inline';
import type { TransportWorkerInbound, TransportWorkerOutbound } from '../shared/messages';
import type { SourceOptions } from '../shared/protocol';
import type { TransportWorkerHandlers } from './TransportWorkerClient';
import { ErrorCode, classifyError, isErrorCode } from '../shared/error-code';
import { RestartableWorkerHost } from './RestartableWorkerHost';

const MAX_SLOTS = 64;

export class TransportWorkerHub {
  private static shared: TransportWorkerHub | null = null;
  private handlers = new Map<string, TransportWorkerHandlers>();
  private activeSources = new Map<string, SourceOptions>();
  private readonly workerHost = new RestartableWorkerHost<TransportWorkerInbound, TransportWorkerOutbound>({
    createWorker: () => new TransportWorker(),
    hasConsumers: () => this.handlers.size > 0,
    replayState: (worker) => {
      for (const [slotId, opts] of this.activeSources) {
        worker.postMessage({ type: 'init', slotId, opts } satisfies TransportWorkerInbound);
      }
    },
    onMessage: (message) => this.dispatch(message),
    onFailure: (message) => this.notifyWorkerFailure(message),
    isHealthyMessage: (message) => message.type === 'open',
    workerErrorMessage: 'transport worker error',
    messageErrorMessage: 'transport worker message could not be deserialized',
  });

  static instance(): TransportWorkerHub {
    if (!TransportWorkerHub.shared) TransportWorkerHub.shared = new TransportWorkerHub();
    return TransportWorkerHub.shared;
  }

  register(slotId: string, handlers: TransportWorkerHandlers): void {
    if (this.handlers.has(slotId)) throw new Error(`TransportWorkerHub: duplicate slotId '${slotId}'`);
    if (this.handlers.size >= MAX_SLOTS) throw new Error(`TransportWorkerHub: exceeding ${MAX_SLOTS} slots`);
    this.handlers.set(slotId, handlers);
    this.workerHost.ensureWorker();
  }

  unregister(slotId: string): void {
    this.handlers.delete(slotId);
    this.activeSources.delete(slotId);
    if (this.handlers.size === 0) this.workerHost.release();
  }

  send(msg: TransportWorkerInbound, transfer?: Transferable[]): void {
    if (msg.type === 'init') this.activeSources.set(msg.slotId, msg.opts);
    else if (msg.type === 'close') this.activeSources.delete(msg.slotId);
    this.workerHost.post(msg, transfer);
  }

  private notifyWorkerFailure(message: string): void {
    const error = {
      code: ErrorCode.WORKER_CRASHED,
      severity: classifyError(ErrorCode.WORKER_CRASHED),
      fatal: true,
      message: `Transport worker crashed: ${message}`,
    } as const;
    for (const handler of this.handlers.values()) handler.onError?.(error);
  }

  private dispatch(msg: TransportWorkerOutbound): void {
    const handlers = this.handlers.get(msg.slotId);
    if (!handlers) return;
    switch (msg.type) {
      case 'open': handlers.onOpen?.(); break;
      case 'close': handlers.onClose?.({
        reason: msg.reason,
        code: msg.code,
        wasClean: msg.wasClean,
        willReconnect: msg.willReconnect,
      }); break;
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
