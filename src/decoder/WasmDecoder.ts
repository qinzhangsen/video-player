import { DecoderEmitter } from './IDecoder';
import type { IDecoder } from './IDecoder';
import type { VideoConfig, VideoPacket } from '@shared/media';
import type { DecoderStats } from '@shared/stats';

interface WasmCallback {
  setVideoCodec: (codec: number) => void;
  setVideoSize: (width: number, height: number) => void;
  draw: (timestamp: number, y: number, u: number, v: number) => void;
}

interface WasmModule {
  HEAPU8: Uint8Array;
  VideoDecoder: new (callback: WasmCallback) => {
    decode: (data: ArrayBuffer, timestamp: number) => void;
    clear: () => void;
  };
}

type WasmFactory = (options: {
  locateFile: (file: string) => string;
  print?: (message: string) => void;
  printErr?: (message: string) => void;
}) => Promise<WasmModule>;

/** FFmpeg decoder compiled from Jessibuca's decoder.cpp. */
export class WasmDecoder extends DecoderEmitter implements IDecoder {
  readonly backend = 'wasm-ffmpeg' as const;
  readonly hwAccelerated = false;

  private module: WasmModule | null = null;
  private decoder?: InstanceType<WasmModule['VideoDecoder']>;
  private config: VideoConfig | null = null;
  private width = 0;
  private height = 0;
  private configured = false;
  private waitingForKeyFrame = true;
  private framesDecoded = 0;
  private framesDropped = 0;
  private fpsStartAt = 0;
  private fpsCount = 0;
  private lastStatsAt = 0;
  private stats: DecoderStats = {
    backend: 'wasm-ffmpeg',
    hwAccelerated: false,
    fps: 0,
    dropped: 0,
    decodeLatencyMs: 0,
    queueDepth: 0,
  };

  async configure(config: VideoConfig): Promise<void> {
    if (this.config && this.config.codec === config.codec &&
        this.width === config.codedWidth && this.height === config.codedHeight && this.configured) {
      return;
    }

    this.closeDecoder();
    const factory = await loadWasmFactory();
    const module = await factory({
      locateFile: (file) => new URL(`/${file}`, self.location.origin).href,
      print: (message) => console.debug('[wasm]', message),
      printErr: (message) => console.warn('[wasm]', message),
    });
    this.module = module;
    this.config = config;
    this.width = config.codedWidth;
    this.height = config.codedHeight;

    const callback: WasmCallback = {
      setVideoCodec: () => {},
      setVideoSize: (width, height) => {
        this.width = width;
        this.height = height;
      },
      draw: (timestamp, y, u, v) => this.emitFrame(timestamp, y, u, v),
    };
    this.decoder = new module.VideoDecoder(callback);

    if (config.description) {
      const codecId = config.codec.startsWith('avc') ? 7 : 12;
      const sequence = new Uint8Array(5 + config.description.byteLength);
      sequence[0] = 0x10 | codecId;
      sequence[1] = 0;
      sequence.set(new Uint8Array(config.description), 5);
      this.decoder.decode(sequence.buffer, 0);
    }

    this.configured = true;
    this.waitingForKeyFrame = true;
    this.emit('configured', { backend: this.backend });
  }

  decode(packet: VideoPacket): void {
    if (!this.decoder || !this.configured || !this.config) {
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

    const codecId = packet.codec === 'avc' ? 7 : 12;
    const frameType = packet.isKeyFrame ? 1 : 2;
    // FFmpeg is initialized with the AVC/HVCC configuration record, so it
    // expects the same length-prefixed NALU payload emitted by FlvDemuxer.
    const bitstream = new Uint8Array(packet.data);
    const payload = new Uint8Array(5 + bitstream.length);
    payload[0] = (frameType << 4) | codecId;
    payload[1] = 1;
    payload[2] = 0;
    payload[3] = 0;
    payload[4] = 0;
    payload.set(bitstream, 5);

    try {
      this.decoder.decode(payload.buffer, Math.max(0, Math.floor(packet.pts)));
    } catch (error) {
      this.framesDropped++;
      this.emit('error', {
        code: 'WASM_DECODE',
        fatal: true,
        message: error instanceof Error ? error.message : String(error),
      });
      this.configured = false;
    }
  }

  async flush(): Promise<void> {}

  reset(): void {
    this.closeDecoder();
    this.configured = false;
    this.waitingForKeyFrame = true;
  }

  close(): void {
    this.closeDecoder();
    this.module = null;
    this.configured = false;
    this.removeAllListeners();
  }

  getStats(): DecoderStats {
    return { ...this.stats };
  }

  private closeDecoder(): void {
    if (this.decoder) {
      try { this.decoder.clear(); } catch { /* decoder may already be released */ }
    }
    this.decoder = undefined;
  }

  private emitFrame(timestamp: number, yPtr: number, uPtr: number, vPtr: number): void {
    const heap = this.module?.HEAPU8;
    if (!heap || this.width <= 0 || this.height <= 0) {
      this.emit('error', {
        code: 'WASM_HEAP_UNAVAILABLE',
        fatal: true,
        message: 'WASM module does not expose HEAPU8; rebuild with -s EXPORTED_RUNTIME_METHODS=HEAPU8',
      });
      return;
    }

    const ySize = this.width * this.height;
    const chromaSize = (this.width >> 1) * (this.height >> 1);
    const buffer = new Uint8Array(ySize + chromaSize * 2);
    buffer.set(heap.subarray(yPtr, yPtr + ySize), 0);
    buffer.set(heap.subarray(uPtr, uPtr + chromaSize), ySize);
    buffer.set(heap.subarray(vPtr, vPtr + chromaSize), ySize + chromaSize);

    const frame = new VideoFrame(buffer, {
      format: 'I420',
      codedWidth: this.width,
      codedHeight: this.height,
      timestamp: Math.max(0, timestamp) * 1000,
      layout: [
        { offset: 0, stride: this.width },
        { offset: ySize, stride: this.width >> 1 },
        { offset: ySize + chromaSize, stride: this.width >> 1 },
      ],
    });

    this.framesDecoded++;
    this.fpsCount++;
    const now = performance.now();
    if (this.fpsStartAt === 0) this.fpsStartAt = now;
    if (now - this.lastStatsAt >= 1000) {
      const elapsed = Math.max((now - this.fpsStartAt) / 1000, 0.001);
      this.stats.fps = this.fpsCount / elapsed;
      this.stats.dropped = this.framesDropped;
      this.lastStatsAt = now;
      this.fpsStartAt = now;
      this.fpsCount = 0;
      this.emit('stats', { ...this.stats });
    }
    this.emit('frame', frame);
  }
}

async function loadWasmFactory(): Promise<WasmFactory> {
  // Vite copies public assets as-is and does not allow importing them from source.
  // Load the Emscripten ES module at runtime so it remains a Worker-compatible asset.
  const response = await fetch('/decoder.js', { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`Failed to load /decoder.js (${response.status})`);
  const source = await response.text();
  const blobUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  let imported: { default?: WasmFactory };
  try {
    imported = await import(/* @vite-ignore */ blobUrl) as { default?: WasmFactory };
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
  if (typeof imported.default !== 'function') {
    throw new Error('Invalid /decoder.js: expected an ESM Emscripten factory');
  }
  return imported.default;
}
