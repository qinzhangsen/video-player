/**
 * 解码 Worker 的主线程端。
 *
 * 32 路视频墙下不再"每路一个 Worker"。DecoderWorkerClient 退化为一个"句柄"，
 * 只向共享的 DecoderWorkerHub 注册/注销自身 playerId，实际的 Worker 由 Hub 统一持有。
 * 这样上层（PlaybackEngine）无需感知底层是共享 Worker。
 */

import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '../shared/media';
import type { PcmAudioFrame } from '../audio/types';
import type { WorkerDecoderMode, DecoderBackend } from '../decoder/IDecoder';
import { DecoderWorkerHub } from './DecoderWorkerHub';
import type { DecoderAssetOptions } from '../shared/protocol';

export interface DecoderWorkerHandlers {
  onConfigured?: (backend: DecoderBackend) => void;
  onFrame?: (frame: VideoFrame, pts: number, dur: number) => void;
  onAudio?: (frame: PcmAudioFrame) => void;
  onStats?: (info: { fps: number; dropped: number }) => void;
  onError?: (err: { code: string; fatal: boolean; message: string }) => void;
}

export class DecoderWorkerClient {
  private playerId: string;
  private hub: DecoderWorkerHub;

  constructor(playerId: string, handlers: DecoderWorkerHandlers, hub = DecoderWorkerHub.instance()) {
    this.playerId = playerId;
    this.hub = hub;
    this.hub.register(playerId, handlers);
  }

  configure(config: VideoConfig, mode: WorkerDecoderMode = 'auto', assets?: DecoderAssetOptions): void {
    this.hub.send({ type: 'configure', playerId: this.playerId, config, mode, assets });
  }

  decode(packet: VideoPacket): void {
    this.hub.send({ type: 'decode', playerId: this.playerId, packet }, [packet.data]);
  }

  configureAudio(config: AudioConfig, outputSampleRate?: number, assets?: DecoderAssetOptions): void {
    this.hub.send({ type: 'configureAudio', playerId: this.playerId, config, outputSampleRate, assets });
  }

  decodeAudio(packet: AudioPacket): void {
    this.hub.send({ type: 'decodeAudio', playerId: this.playerId, packet }, [packet.data]);
  }

  async flush(): Promise<void> {
    this.hub.send({ type: 'flush', playerId: this.playerId });
  }

  reset(): void {
    this.hub.send({ type: 'reset', playerId: this.playerId });
  }

  /**
   * 共享 Worker 语义下，terminate 只销毁本实例 在 Worker 内的资源并注销回调，
   * 绝不能终止整个 Worker（会拖垮其他通道）。
   */
  terminate(): void {
    this.hub.send({ type: 'close', playerId: this.playerId });
    this.hub.unregister(this.playerId);
  }
}
