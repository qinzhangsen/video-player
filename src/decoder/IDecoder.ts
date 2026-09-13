// 解码器统一抽象：上层不关心底层使用浏览器解码器还是 FFmpeg-WASM。
import type { VideoConfig, VideoPacket } from '../shared/media';
import type { DecoderStats } from '../shared/stats';
import type { AudioConfig, AudioPacket } from '../shared/media';
import type { PcmAudioFrame } from '../audio/types';

export type DecoderBackend = 'webcodecs-hw' | 'webcodecs-sw' | 'wasm-ffmpeg';

export type DecoderMode = 'auto' | 'hardware' | 'software';

export interface DecoderEvents {
  configured: { backend: DecoderBackend };
  frame: VideoFrame;
  audio: PcmAudioFrame;
  stats: DecoderStats;
  error: { code: string; fatal: boolean; message: string };
}

type Listener<T> = (data: T) => void;

export interface IDecoder {
  readonly backend: DecoderBackend;
  readonly hwAccelerated: boolean;

  configure(config: VideoConfig): Promise<void>;
  decode(packet: VideoPacket): void;
  /** 音频能力由 WASM 解码器实现；硬件 WebCodecs 解码器无需实现。 */
  configureAudio?(config: AudioConfig, outputSampleRate?: number): Promise<void>;
  decodeAudio?(packet: AudioPacket): void;
  flush(): Promise<void>;
  reset(): void;
  close(): void;

  on<E extends keyof DecoderEvents>(event: E, listener: Listener<DecoderEvents[E]>): () => void;
  getStats(): DecoderStats;
}

export class DecoderEmitter {
  private listeners = new Map<keyof DecoderEvents, Set<Listener<unknown>>>();

  on<E extends keyof DecoderEvents>(event: E, listener: Listener<DecoderEvents[E]>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as Listener<unknown>);
    return () => this.listeners.get(event)?.delete(listener as Listener<unknown>);
  }

  protected emit<E extends keyof DecoderEvents>(event: E, data: DecoderEvents[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const l of set) {
      try {
        (l as Listener<DecoderEvents[E]>)(data);
      } catch (err) {
        console.error(`[decoder] listener for ${String(event)} threw`, err);
      }
    }
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }
}
