/** 共享解码 Worker：按 playerId 路由，并在崩溃后重放解码配置。 */
import DecoderWorker from '../workers/decoder.worker?worker&inline';
import type { DecoderWorkerInbound, DecoderWorkerOutbound } from '../shared/messages';
import type { DecoderBackend } from '../decoder/IDecoder';
import type { DecoderWorkerHandlers } from './DecoderWorkerClient';
import { RestartableWorkerHost } from './RestartableWorkerHost';
import { ErrorCode } from '../shared/error-code';


interface DecoderState {
  video?: Extract<DecoderWorkerInbound, { type: 'configure' }>;
  audio?: Extract<DecoderWorkerInbound, { type: 'configureAudio' }>;
  awaitingKeyframe: boolean;
}

export class DecoderWorkerHub {
  private static shared: DecoderWorkerHub | null = null;
  private handlers = new Map<string, DecoderWorkerHandlers>();
  private states = new Map<string, DecoderState>();
  private readonly workerHost = new RestartableWorkerHost<DecoderWorkerInbound, DecoderWorkerOutbound>({
    createWorker: () => new DecoderWorker(),
    hasConsumers: () => this.handlers.size > 0,
    replayState: (worker) => {
      for (const state of this.states.values()) {
        if (state.video) worker.postMessage(state.video);
        if (state.audio) worker.postMessage(state.audio);
        state.awaitingKeyframe = Boolean(state.video);
      }
    },
    onMessage: (message) => this.dispatch(message),
    onStaleMessage: (message) => {
      if (message.type === 'frame') message.frame.close();
    },
    onFailure: (message) => this.notifyWorkerFailure(message),
    isHealthyMessage: (message) => message.type === 'configured',
    workerErrorMessage: 'decoder worker error',
    messageErrorMessage: 'decoder worker message could not be deserialized',
  });

  static instance(): DecoderWorkerHub {
    if (!DecoderWorkerHub.shared) DecoderWorkerHub.shared = new DecoderWorkerHub();
    return DecoderWorkerHub.shared;
  }

  register(playerId: string, handlers: DecoderWorkerHandlers): void {
    if (this.handlers.has(playerId)) throw new Error(`DecoderWorkerHub: duplicate playerId '${playerId}'`);
    this.handlers.set(playerId, handlers);
    this.states.set(playerId, { awaitingKeyframe: false });
    this.workerHost.ensureWorker();
  }

  unregister(playerId: string): void {
    this.handlers.delete(playerId);
    this.states.delete(playerId);
    if (this.handlers.size === 0) this.workerHost.release();
  }

  send(msg: DecoderWorkerInbound, transfer?: Transferable[]): void {
    const state = this.states.get(msg.playerId);
    if (state) {
      if (msg.type === 'configure') state.video = msg;
      else if (msg.type === 'configureAudio') state.audio = msg;
      else if (msg.type === 'reset') {
        state.video = undefined;
        state.audio = undefined;
        state.awaitingKeyframe = false;
      } else if (msg.type === 'close') {
        this.states.delete(msg.playerId);
      } else if (msg.type === 'decode' && state.awaitingKeyframe) {
        if (!msg.packet.isKeyFrame) return;
        state.awaitingKeyframe = false;
      }
    }

    this.workerHost.post(msg, transfer);
  }

  private notifyWorkerFailure(message: string): void {
    for (const state of this.states.values()) state.awaitingKeyframe = Boolean(state.video);
    const error = {
      code: ErrorCode.WORKER_CRASHED,
      fatal: true,
      message: `Decoder worker crashed: ${message}`,
    };
    for (const handler of this.handlers.values()) handler.onError?.(error);
  }

  private dispatch(msg: DecoderWorkerOutbound): void {
    const handlers = this.handlers.get(msg.playerId);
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
            code: ErrorCode.WORKER_INTERNAL,
            fatal: false,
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
