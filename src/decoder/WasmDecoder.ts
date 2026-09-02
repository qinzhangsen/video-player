import { DecoderEmitter } from './IDecoder';
import type { IDecoder } from './IDecoder';
import type { VideoConfig, VideoPacket } from '../shared/media';
import type { DecoderStats } from '../shared/stats';
import type { DecoderAssetOptions } from '../shared/protocol';

interface WasmCallback {
  /** C++ 侧发现编码类型时回调；当前由配置阶段确定，因此无需额外处理。 */
  setVideoCodec: (codec: number) => void;
  /** 分辨率变化时回调，FFmpeg 输出帧的实际尺寸以此为准。 */
  setVideoSize: (width: number, height: number) => void;
  /** 每解码出一帧时回调，参数是 WASM 堆中的 Y/U/V 指针。 */
  draw: (timestamp: number, y: number, u: number, v: number) => void;
}

interface WasmModule {
  /** 需要使用带 EXPORTED_RUNTIME_METHODS=HEAPU8 参数生成的 decoder.js。 */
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

/**
 * Jessibuca decoder.cpp 的 FFmpeg-WASM 适配器。
 *
 * 该类把 hqVideoPlayer 的 VideoPacket 转换为 Jessibuca C++ 解码器
 * 需要的 FLV 视频包格式，并把 C++ 回调中的 YUV 平面封装为 VideoFrame。
 */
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
  private readonly assets?: DecoderAssetOptions;
  private stats: DecoderStats = {
    backend: 'wasm-ffmpeg',
    hwAccelerated: false,
    fps: 0,
    dropped: 0,
    decodeLatencyMs: 0,
    queueDepth: 0,
  };

  constructor(assets?: DecoderAssetOptions) {
    super();
    this.assets = assets;
  }

  async configure(config: VideoConfig): Promise<void> {
    // 同一个序列头可能因为重连或重复事件多次到达，配置未变化时复用当前实例。
    if (this.config && this.config.codec === config.codec &&
        this.width === config.codedWidth && this.height === config.codedHeight && this.configured) {
      return;
    }

    // 配置变化（例如分辨率或编码切换）必须先释放旧的 C++ 解码器。
    this.closeDecoder();
    const factory = await loadWasmFactory(this.assets);
    const module = await factory({
      locateFile: (file) => this.assets?.wasmUrl
        ? resolveAssetUrl(this.assets.wasmUrl)
        : (this.assets?.decoderUrl
          ? new URL(file, resolveAssetUrl(this.assets.decoderUrl)).href
          : new URL(`/${file}`, self.location.origin).href),
      print: (message) => console.debug('[wasm]', message),
      printErr: (message) => console.warn('[wasm]', message),
    });
    this.module = module;
    this.config = config;
    this.width = config.codedWidth;
    this.height = config.codedHeight;

    // C++ 解码器通过这些回调把尺寸和帧地址通知给 JS。
    const callback: WasmCallback = {
      setVideoCodec: () => {},
      setVideoSize: (width, height) => {
        this.width = width;
        this.height = height;
      },
      draw: (timestamp, y, u, v) => this.emitFrame(timestamp, y, u, v),
    };
    this.decoder = new module.VideoDecoder(callback);

    // decoder.cpp 的第一次输入必须是 sequence header：前 5 字节模拟 FLV 视频头，
    // 后面放 AVCDecoderConfigurationRecord 或 HEVCDecoderConfigurationRecord。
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
    // reset/configure 后必须从关键帧开始，否则 FFmpeg 没有参考帧无法恢复图像。
    if (this.waitingForKeyFrame) {
      if (!packet.isKeyFrame) {
        this.framesDropped++;
        return;
      }
      this.waitingForKeyFrame = false;
    }

    const codecId = packet.codec === 'avc' ? 7 : 12;
    const frameType = packet.isKeyFrame ? 1 : 2;
    // FFmpeg 已使用 AVC/HVCC 配置记录初始化，因此这里必须保持 FLV demuxer
    // 输出的长度前缀 NALU，不能转换成 Annex-B，否则 HEVC 会把起始码误判成长度。
    const bitstream = new Uint8Array(packet.data);
    const payload = new Uint8Array(5 + bitstream.length);
    payload[0] = (frameType << 4) | codecId;
    payload[1] = 1;
    payload[2] = 0;
    payload[3] = 0;
    payload[4] = 0;
    payload.set(bitstream, 5);

    // decoder.cpp 的 timestamp 参数单位是毫秒，而 VideoFrame 使用微秒。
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

    // decoder.cpp 为每个平面分配连续内存：Y=WxH，U/V 各为四分之一大小（I420）。
    const ySize = this.width * this.height;
    const chromaSize = (this.width >> 1) * (this.height >> 1);
    // 必须复制 WASM 内存。FFmpeg 解码下一帧时会复用这些地址，直接保留视图会导致花屏。
    const buffer = new Uint8Array(ySize + chromaSize * 2);
    buffer.set(heap.subarray(yPtr, yPtr + ySize), 0);
    buffer.set(heap.subarray(uPtr, uPtr + chromaSize), ySize);
    buffer.set(heap.subarray(vPtr, vPtr + chromaSize), ySize + chromaSize);

    // layout 明确描述三个平面的偏移和 stride，避免浏览器按 RGBA 或错误步长解释数据。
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

async function loadWasmFactory(assets?: DecoderAssetOptions): Promise<WasmFactory> {
  // Vite copies public assets as-is and does not allow importing them from source.
  // Load the Emscripten ES module at runtime so it remains a Worker-compatible asset.
  const decoderUrl = resolveAssetUrl(assets?.decoderUrl ?? '/decoder.js');
  const response = await fetch(decoderUrl, { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`Failed to load ${decoderUrl} (${response.status})`);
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

function resolveAssetUrl(value: string): string {
  try {
    return new URL(value).href;
  } catch {
    return new URL(value, self.location.origin).href;
  }
}
