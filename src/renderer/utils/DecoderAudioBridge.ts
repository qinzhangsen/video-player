import type { AudioEngine } from '../../audio/AudioEngine';
import type { DecoderWorkerClient } from '../../core/DecoderWorkerClient';
import { MAX_PENDING_AUDIO_PACKETS } from '../../shared/defaults';
import type { AudioConfig, AudioPacket } from '../../shared/media';
import type { DecoderAssetOptions } from '../../shared/protocol';
import { BoundedMediaQueue } from '../../shared/BoundedMediaQueue';

/** 管理 DecoderWorker 音频配置期间的异步状态和有界等待队列。 */
export class DecoderAudioBridge {
  private ready = false;
  private generation = 0;
  private disposed = false;
  private readonly pending = new BoundedMediaQueue<AudioPacket>({
    maxItems: MAX_PENDING_AUDIO_PACKETS,
    measureBytes: (packet) => packet.data.byteLength,
    getTimestamp: (packet) => packet.pts,
  });

  constructor(
    private readonly audio: AudioEngine,
    private readonly getDecoder: () => DecoderWorkerClient | null,
    private readonly assets: DecoderAssetOptions,
  ) {}

  async configure(config: AudioConfig): Promise<void> {
    const generation = ++this.generation;
    this.ready = false;
    const outputSampleRate = await this.audio.configure(config);
    const decoder = this.getDecoder();
    if (this.disposed || generation !== this.generation || !decoder) return;
    if (this.audio.currentPath !== 'wasm') {
      this.ready = true;
      this.pending.clear();
      return;
    }
    decoder.configureAudio(config, outputSampleRate, this.assets);
    this.ready = true;
    for (const packet of this.pending.drain()) decoder.decodeAudio(packet);
  }

  enqueue(packet: AudioPacket): void {
    const decoder = this.getDecoder();
    if (this.disposed || !decoder) return;
    if (!this.ready) {
      this.pending.push(packet);
      return;
    }
    decoder.decodeAudio(packet);
  }

  reset(): void {
    this.generation += 1;
    this.ready = false;
    this.pending.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.reset();
  }
}
