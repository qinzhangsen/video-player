/**
 * 解码 Worker 的主线程端。
 *
 * 32 路视频墙下不再"每路一个 Worker"。DecoderWorkerClient 退化为一个"句柄"，
 * 只向共享的 DecoderWorkerHub 注册/注销自身 slotId，实际的 Worker 由 Hub 统一持有。
 * 这样上层（MonitorSlot）无需感知底层是共享 Worker。
 */

import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '../shared/media';
import type { PcmAudioFrame } from '../audio/types';
import type { DecoderMode, DecoderBackend } from '../decoder/IDecoder';
import { DecoderWorkerHub } from './DecoderWorkerHub';
import type { DecoderAssetOptions } from '../shared/protocol';

export interface DecoderWorkerHandlers {
  onConfigured?: (backend: DecoderBackend) => void;
  onFrame?: (frame: VideoFrame, pts: number, dur: number) => void;
  onAudio?: (frame: PcmAudioFrame) => void;
  onStats?: (info: { fps: number; dropped: number; decodeLatencyMs: number }) => void;
  onError?: (err: { code: string; fatal: boolean; message: string }) => void;
}

export class DecoderWorkerClient {
  private slotId: string;
  private hub: DecoderWorkerHub;

  constructor(slotId: string, handlers: DecoderWorkerHandlers, hub = DecoderWorkerHub.instance()) {
    this.slotId = slotId;
    this.hub = hub;
    this.hub.register(slotId, handlers);
  }

  configure(config: VideoConfig, mode: DecoderMode = 'auto', assets?: DecoderAssetOptions): void {
    this.hub.send({ type: 'configure', slotId: this.slotId, config, mode, assets });
  }

  decode(packet: VideoPacket): void {
    this.hub.send({ type: 'decode', slotId: this.slotId, packet }, [packet.data]);
  }

  configureAudio(config: AudioConfig, outputSampleRate?: number, assets?: DecoderAssetOptions): void {
    this.hub.send({ type: 'configureAudio', slotId: this.slotId, config, outputSampleRate, assets });
  }

  decodeAudio(packet: AudioPacket): void {
    this.hub.send({ type: 'decodeAudio', slotId: this.slotId, packet }, [packet.data]);
  }

  async flush(): Promise<void> {
    this.hub.send({ type: 'flush', slotId: this.slotId });
  }

  reset(): void {
    this.hub.send({ type: 'reset', slotId: this.slotId });
  }

  /**
   * 共享 Worker 语义下，terminate 只销毁本 slot 在 Worker 内的资源并注销回调，
   * 绝不能终止整个 Worker（会拖垮其他通道）。
   */
  terminate(): void {
    this.hub.send({ type: 'close', slotId: this.slotId });
    this.hub.unregister(this.slotId);
  }
}
