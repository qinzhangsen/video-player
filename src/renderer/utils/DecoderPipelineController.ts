import type { AudioEngine } from '../../audio/AudioEngine';
import { DecoderWorkerClient, type DecoderWorkerHandlers } from '../../core/DecoderWorkerClient';
import { DecoderWorkerHub } from '../../core/DecoderWorkerHub';
import type { DecoderBackend, WorkerDecoderMode } from '../../decoder/IDecoder';
import { ErrorCode, classifyError, type PipelineError } from '../../shared/error-code';
import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '../../shared/media';
import type { DecoderAssetOptions } from '../../shared/protocol';
import type { PipelineErrorPayload, RenderBackend, RenderPipelineStats } from '../types';
import { mapDecoderErrorCode } from './pipeline-utils';
import { DecoderAudioBridge } from './DecoderAudioBridge';

export interface DecoderPipelineControllerOptions {
  playerId: string;
  mode: WorkerDecoderMode;
  assets: DecoderAssetOptions;
  audio: AudioEngine;
  initialBackend: RenderBackend;
  onConfigured: (backend: DecoderBackend) => void;
  onFrame: (frame: VideoFrame) => void;
  onStateError: (error: PipelineError) => void;
  onError: (error: PipelineErrorPayload) => void;
}

/** Wasm/WebCodecs 渲染管线共用的 DecoderWorker 生命周期与错误桥接。 */
export class DecoderPipelineController {
  private decoder: DecoderWorkerClient | null = null;
  private readonly audioBridge: DecoderAudioBridge;
  private backend: RenderBackend;
  private fps = 0;
  private framesDecoded = 0;
  private dropped = 0;
  private disposed = false;

  constructor(private readonly options: DecoderPipelineControllerOptions) {
    this.backend = options.initialBackend;
    this.audioBridge = new DecoderAudioBridge(
      options.audio,
      () => this.decoder,
      options.assets,
    );
  }

  attach(): void {
    if (this.disposed) throw new Error('DecoderPipelineController: disposed');
    if (this.decoder) return;
    this.decoder = new DecoderWorkerClient(
      this.options.playerId,
      this.buildHandlers(),
      DecoderWorkerHub.instance(),
    );
  }

  detach(): void {
    this.decoder?.terminate();
    this.decoder = null;
    this.audioBridge.reset();
  }

  dispose(): void {
    if (this.disposed) return;
    this.detach();
    this.audioBridge.dispose();
    this.disposed = true;
  }

  configureVideo(config: VideoConfig): void {
    this.framesDecoded = 0;
    this.decoder?.configure(config, this.options.mode, this.options.assets);
  }

  decodeVideo(packet: VideoPacket): void {
    const decoder = this.decoder;
    if (!decoder) {
      this.dropped += 1;
      return;
    }
    this.options.audio.setVideoClock(packet.pts);
    decoder.decode(packet);
  }

  configureAudio(config: AudioConfig): void {
    if (!this.decoder) return;
    void this.audioBridge.configure(config);
  }

  decodeAudio(packet: AudioPacket): void {
    this.audioBridge.enqueue(packet);
  }

  flush(): void {
    void this.decoder?.flush();
  }

  recordDrop(count = 1): void {
    this.dropped += count;
  }

  reportRenderError(error: unknown): void {
    const code = ErrorCode.WS_FLV_DECODE_ERROR;
    this.options.onError({
      code,
      severity: classifyError(code),
      fatal: false,
      message: error instanceof Error ? error.message : String(error),
      detail: error,
    });
  }

  getStats(): RenderPipelineStats {
    return {
      backend: this.backend, fps: this.fps, dropped: this.dropped,
      media: { framesDecoded: this.framesDecoded },
    };
  }

  private buildHandlers(): DecoderWorkerHandlers {
    return {
      onConfigured: (backend) => {
        this.backend = backend;
        this.options.onConfigured(backend);
      },
      onFrame: (frame) => {
        this.framesDecoded++;
        this.options.audio.setVideoClock(frame.timestamp / 1000);
        this.options.onFrame(frame);
      },
      onAudio: (frame) => this.options.audio.enqueue(frame),
      onStats: (info) => {
        this.fps = info.fps;
        this.dropped = info.dropped;
      },
      onError: (error) => this.handleError(error),
    };
  }

  private handleError(error: { code: string; fatal: boolean; message: string }): void {
    if (error.code.startsWith('AUDIO_')) {
      const code = ErrorCode.WS_FLV_DECODE_ERROR;
      this.options.onError({
        code,
        severity: classifyError(code),
        fatal: false,
        message: error.message,
        detail: { originalCode: error.code },
      });
      return;
    }
    const code = mapDecoderErrorCode(error.code);
    const detail = { originalCode: error.code };
    const pipelineError = {
      code,
      severity: classifyError(code),
      message: error.message,
      detail,
    } satisfies PipelineError;
    this.options.onStateError(pipelineError);
    this.options.onError({ ...pipelineError, fatal: error.fatal });
  }
}
