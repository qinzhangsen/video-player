// 解码器统一抽象：上层不关心底层使用浏览器解码器还是 FFmpeg-WASM。
import type { VideoConfig, VideoPacket } from '../shared/media';
import type { DecoderStats } from '../shared/stats';
import type { PcmAudioFrame } from '../audio/types';
import { TypedEventEmitter } from '../shared/TypedEventEmitter';

export type DecoderBackend = 'webcodecs-hw' | 'webcodecs-sw' | 'wasm-ffmpeg';

export type DecoderMode = 'auto' | 'hardware' | 'software';
/** Worker 内部区分 FFmpeg 软解和显式要求 WebCodecs 软件解码。 */
export type WorkerDecoderMode = DecoderMode | 'webcodecs-sw';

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

  configure(config: VideoConfig): Promise<void>;
  decode(packet: VideoPacket): void;
  flush(): Promise<void>;
  reset(): void;
  close(): void;

  on<E extends keyof DecoderEvents>(event: E, listener: Listener<DecoderEvents[E]>): () => void;
}

export class DecoderEmitter extends TypedEventEmitter<DecoderEvents> {
  constructor() {
    super('decoder');
  }
}
