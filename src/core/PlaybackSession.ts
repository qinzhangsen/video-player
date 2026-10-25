import type { SourceOptions } from '../shared/protocol';
import type { RenderPipeline } from '../renderer/types';
import type { TransportWorkerClient } from './TransportWorkerClient';

/**
 * Engine-level lifecycle contract. The implementation may be backed by the
 * shared Transport Worker or by a pipeline that owns its network session.
 */
export interface PlaybackSession {
  start(source: SourceOptions): void;
  stop(): void;
  /** Returns true when pause kept the session resumable in place. */
  pause(): boolean;
  resume(): Promise<void> | void;
  destroy(): void;
}

export class TransportPlaybackSession implements PlaybackSession {
  private readonly transport: TransportWorkerClient;

  constructor(transport: TransportWorkerClient) {
    this.transport = transport;
  }

  start(source: SourceOptions): void {
    this.transport.start(source);
  }

  stop(): void {
    this.transport.close();
  }

  pause(): boolean {
    this.transport.close();
    return false;
  }

  resume(): void {
    // PlaybackEngine starts a stopped transport through start(source).
  }

  destroy(): void {
    this.transport.terminate();
  }
}

export class PipelinePlaybackSession implements PlaybackSession {
  private readonly pipeline: RenderPipeline;

  constructor(pipeline: RenderPipeline) {
    this.pipeline = pipeline;
  }

  start(source: SourceOptions): void {
    if (this.pipeline.load) {
      this.pipeline.load(source);
      return;
    }
    throw new Error('Playback pipeline does not provide load()');
  }

  stop(): void {
    this.pipeline.unload?.();
  }

  pause(): boolean {
    if (this.pipeline.pause) {
      this.pipeline.pause();
      return true;
    }
    this.pipeline.unload?.();
    return false;
  }

  resume(): Promise<void> | void {
    return this.pipeline.resume?.();
  }

  destroy(): void {
    // RenderPipeline.dispose() owns final resource cleanup.
  }
}
