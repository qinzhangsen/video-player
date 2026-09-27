// 解复用器接口：把容器字节流拆成配置消息和音视频数据包。
import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '../shared/media';
import { TypedEventEmitter } from '../shared/TypedEventEmitter';

export interface DemuxerEvents {
  videoConfig: VideoConfig;
  videoPacket: VideoPacket;
  audioConfig: AudioConfig;
  audioPacket: AudioPacket;
  error: Error;
}

export interface IDemuxer {
  /** 输入传输层的原始字节，可能只包含不完整的帧。 */
  feed(bytes: Uint8Array): void;
  reset(): void;

  on<E extends keyof DemuxerEvents>(event: E, listener: (data: DemuxerEvents[E]) => void): () => void;
}

export class DemuxerEmitter extends TypedEventEmitter<DemuxerEvents> {
  constructor() {
    super('demuxer');
  }
}
