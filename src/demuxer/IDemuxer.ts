// 解复用器接口：把容器字节流拆成配置消息和音视频数据包。
import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '../shared/media';

export interface DemuxerEvents {
  videoConfig: VideoConfig;
  videoPacket: VideoPacket;
  audioConfig: AudioConfig;
  audioPacket: AudioPacket;
  error: Error;
}

export interface IDemuxer {
  readonly type: 'flv' | 'ts' | 'fmp4' | 'rtp';

  /** Feed raw bytes from transport. May be incomplete frames. */
  feed(bytes: Uint8Array): void;
  reset(): void;

  on<E extends keyof DemuxerEvents>(event: E, listener: (data: DemuxerEvents[E]) => void): () => void;
}

type Listener<T> = (data: T) => void;

export class DemuxerEmitter {
  private listeners = new Map<keyof DemuxerEvents, Set<Listener<unknown>>>();

  on<E extends keyof DemuxerEvents>(event: E, listener: Listener<DemuxerEvents[E]>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as Listener<unknown>);
    return () => this.listeners.get(event)?.delete(listener as Listener<unknown>);
  }

  protected emit<E extends keyof DemuxerEvents>(event: E, data: DemuxerEvents[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const l of set) {
      try {
        (l as Listener<DemuxerEvents[E]>)(data);
      } catch (err) {
        console.error(`[demuxer] listener for ${String(event)} threw`, err);
      }
    }
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }
}
