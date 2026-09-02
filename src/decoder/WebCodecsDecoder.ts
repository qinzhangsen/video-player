import { DecoderEmitter } from './IDecoder';
import type { IDecoder, DecoderBackend } from './IDecoder';
import { chooseBackend } from './DecoderProbe';
import type { VideoConfig, VideoPacket } from '../shared/media';
import type { DecoderStats } from '../shared/stats';

/**
 * WebCodecs VideoDecoder wrapper with automatic HW/SW selection,
 * keyframe pruning, error recovery, and frame accounting.
 */
export class WebCodecsDecoder extends DecoderEmitter implements IDecoder {
  private decoder: VideoDecoder | null = null;
  private currentBackend: DecoderBackend = 'webcodecs-hw';
  private hwAcceleratedFlag = false;
  private currentConfig: VideoConfig | null = null;
  private configured = false;
  private waitingForKeyFrame = true;

  // stats
  private framesDecoded = 0;
  private framesDropped = 0;
  private decodeLatencyMsAvg = 0;
  private fpsStartTime = 0;
  private fpsCount = 0;
  private lastStatsAt = 0;
  private stats: DecoderStats = {
    backend: 'webcodecs-hw',
    hwAccelerated: false,
    fps: 0,
    dropped: 0,
    decodeLatencyMs: 0,
    queueDepth: 0,
  };

  /** Public backend (after configure) */
  get backend(): DecoderBackend {
    return this.currentBackend;
  }

  get hwAccelerated(): boolean {
    return this.hwAcceleratedFlag;
  }

  async configure(config: VideoConfig): Promise<void> {
    // 只有编码格式或分辨率变化时才重建 VideoDecoder，避免重复 sequence header 导致解码器抖动。
    // Already configured with same codec + size — only reset codec change
    if (this.decoder && this.currentConfig &&
        this.currentConfig.codec === config.codec &&
        this.currentConfig.codedWidth === config.codedWidth &&
        this.currentConfig.codedHeight === config.codedHeight) {
      return;
    }

    this.currentConfig = config;
    const backend = await chooseBackend(config, this.currentBackend);
    this.currentBackend = backend;
    this.hwAcceleratedFlag = backend === 'webcodecs-hw';
    this.stats.backend = backend;
    this.stats.hwAccelerated = this.hwAcceleratedFlag;

    this.release();

    const decoder = new VideoDecoder({
      output: (frame) => this.onFrame(frame),
      error: (e) => this.onError(e),
    });

    const decoderConfig: VideoDecoderConfig = {
      codec: config.codec,
      codedWidth: config.codedWidth,
      codedHeight: config.codedHeight,
      hardwareAcceleration: this.hwAcceleratedFlag ? 'prefer-hardware' : 'prefer-software',
      optimizeForLatency: true,
    };
    if (config.description) {
      (decoderConfig as VideoDecoderConfig & { description?: ArrayBuffer }).description = config.description;
    }
    decoder.configure(decoderConfig);
    this.decoder = decoder;
    this.configured = true;
    this.waitingForKeyFrame = true;
    this.emit('configured', { backend });
  }

  decode(packet: VideoPacket): void {
    // WebCodecs 只接受已经配置完成的编码器，并要求配置后的第一帧是关键帧。
    if (!this.decoder || !this.configured) {
      this.framesDropped++;
      return;
    }
    if (this.waitingForKeyFrame) {
      if (!packet.isKeyFrame) {
        this.framesDropped++;
        return;
      }
      this.waitingForKeyFrame = false;
    }

    // On keyframe, reset decoder if behind significantly
    if (packet.isKeyFrame && this.decoder.decodeQueueSize > 8) {
      // Decoder is way behind — reset to reduce latency
      this.release();
      const fresh = new VideoDecoder({
        output: (frame) => this.onFrame(frame),
        error: (e) => this.onError(e),
      });
      const cfg: VideoDecoderConfig = {
        codec: this.currentConfig!.codec,
        codedWidth: this.currentConfig!.codedWidth,
        codedHeight: this.currentConfig!.codedHeight,
        hardwareAcceleration: this.hwAcceleratedFlag ? 'prefer-hardware' : 'prefer-software',
        optimizeForLatency: true,
      };
      if (this.currentConfig!.description) {
        (cfg as VideoDecoderConfig & { description?: ArrayBuffer }).description = this.currentConfig!.description;
      }
      fresh.configure(cfg);
      this.decoder = fresh;
      this.waitingForKeyFrame = true;
      if (!packet.isKeyFrame) {
        this.framesDropped++;
        return;
      }
      this.waitingForKeyFrame = false;
    }

    try {
      // WebCodecs requires non-negative, finite microsecond timestamps.
      // FLV timestamps are ms; clamp negatives (some streams reset to 0 mid-stream).
      const dtsUs = Math.max(0, Math.floor((packet.dts || 0) * 1000));
      const durUs = packet.duration > 0 ? Math.floor(packet.duration * 1000) : undefined;
      const chunk = new EncodedVideoChunk({
        type: packet.isKeyFrame ? 'key' : 'delta',
        timestamp: dtsUs,
        duration: durUs,
        data: packet.data,
      });
      this.decoder.decode(chunk);
      this.updateQueueDepth();
    } catch (e) {
      this.framesDropped++;
      this.onError({
        ...(e instanceof Error ? e : new Error('decode error')),
        message: e instanceof Error ? e.message : String(e),
      } as DOMException);
    }
  }

  async flush(): Promise<void> {
    if (!this.decoder) return;
    try {
      await this.decoder.flush();
    } catch {
      // flush errors are usually non-fatal
    }
  }

  reset(): void {
    this.release();
    this.framesDecoded = 0;
    this.framesDropped = 0;
    this.fpsCount = 0;
    this.fpsStartTime = 0;
    this.configured = false;
    this.waitingForKeyFrame = true;
  }

  close(): void {
    this.release();
    this.removeAllListeners();
    this.configured = false;
    this.waitingForKeyFrame = true;
  }

  getStats(): DecoderStats {
    return { ...this.stats };
  }

  // ---------- internals ----------
  private onFrame(frame: VideoFrame): void {
    this.framesDecoded++;
    this.fpsCount++;
    const now = performance.now();
    if (this.fpsStartTime === 0) this.fpsStartTime = now;
    if (now - this.lastStatsAt >= 1000) {
      const elapsed = (now - this.fpsStartTime) / 1000;
      const fps = elapsed > 0 ? this.fpsCount / elapsed : 0;
      this.stats.fps = fps;
      this.stats.dropped = this.framesDropped;
      this.stats.decodeLatencyMs = this.decodeLatencyMsAvg;
      this.updateQueueDepth();
      this.emit('stats', { ...this.stats });
      this.lastStatsAt = now;
      this.fpsStartTime = now;
      this.fpsCount = 0;
      this.decodeLatencyMsAvg = 0;
    }
    this.emit('frame', frame);
    // caller is responsible for frame.close() once rendered
  }

  private updateQueueDepth(): void {
    if (this.decoder) this.stats.queueDepth = this.decoder.decodeQueueSize;
  }

  private onError(e: DOMException | Error): void {
    // VideoDecoder 出错后通常不可恢复，关闭实例并交给上层决定是否切换 WASM。
    const code = 'code' in e ? e.name : 'Error';
    const message = 'message' in e ? e.message : String(e);
    // Any VideoDecoder error callback puts the decoder into an unrecoverable state.
    // Treat the first error as fatal: close the decoder so subsequent packets are
    // dropped instead of throwing InvalidStateError on every call.
    const isFatal = true;
    this.emit('error', { code, message, fatal: isFatal });
    if (isFatal) {
      this.release();
      this.configured = false;
    }
  }

  private release(): void {
    if (this.decoder) {
      try { this.decoder.close(); } catch { /* ignore */ }
      this.decoder = null;
    }
  }
}
