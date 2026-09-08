// WASM（FFmpeg 软件解码）渲染管线。
// 使用 FFmpeg-WASM 进行软件解码，解码后的 VideoFrame 通过 OffscreenCanvas
// → transferToImageBitmap → videoEl.srcObject 显示。
//
// 与 WebCodecsRendererPipeline 的区别：
// - 解码器为 FFmpeg 而非浏览器 VideoDecoder，CPU 占用高但支持更多编码格式。
// - 适合作为 WebCodecs 失败后的兜底，或用于 HEVC 等 WebCodecs 不稳定的场景。
// - 依赖 /decoder.js (Emscripten) 资源，需要配置 decoderAssets。
//
// 数据流：
//   FlvDemuxer → WasmDecoder → VideoFrame(I420) → OffscreenCanvas → ImageBitmap → <video srcObject>
import type { IDemuxer } from '../demuxer/IDemuxer';
import type { VideoPacket } from '../shared/media';
import type { DecoderAssetOptions } from '../shared/protocol';
import { RenderPipelineEmitter, type RenderPipelineOptions } from './types';
import { WasmDecoder } from '../decoder/WasmDecoder';

export class WasmRendererPipeline extends RenderPipelineEmitter {
  readonly mode = 'wasm' as const;
  readonly needsExternalVideo = false;
  readonly isMseNative = false;

  private _videoEl!: HTMLVideoElement;
  private _autoPlay: boolean;
  private _muted: boolean;
  private _decoder!: WasmDecoder;
  private _assets?: DecoderAssetOptions;
  private _offscreenCanvas!: OffscreenCanvas;
  private _ctx!: OffscreenCanvasRenderingContext2D;
  private _bitmap: ImageBitmap | null = null;
  private _ready = false;
  private _started = false;
  private _destroyed = false;
  private _lastFrameWidth = 0;
  private _lastFrameHeight = 0;
  private _pendingFrames: VideoFrame[] = [];
  private _renderRaf = 0;
  private _cleanupFns: (() => void)[] = [];

  constructor(options: RenderPipelineOptions = {}) {
    super();
    this._autoPlay = options.autoPlay ?? true;
    this._muted = options.muted ?? false;
    this._assets = options.decoderAssets;
    this._videoEl = options.video ?? document.createElement('video');
    this._decoder = new WasmDecoder(this._assets);
  }

  get videoEl(): HTMLVideoElement { return this._videoEl; }

  async init(demuxer: IDemuxer): Promise<void> {
    const unsubVideoConfig = demuxer.on('videoConfig', async (config) => {
      this.emit('videoConfig', config);
      // WASM 解码器需要提前知道分辨率才能分配 YUV 缓冲区
      // 所以在收到 videoConfig 时立即 configure
      await this._decoder.configure(config);
      // 创建初始 canvas
      this._ensureCanvas(config.codedWidth, config.codedHeight);
      this._ready = true;
      this._videoEl.muted = this._muted;
      this._videoEl.playsInline = true;
      this.emit('ready');
    });
    const unsubAudioConfig = demuxer.on('audioConfig', (config) => {
      this.emit('audioConfig', config);
    });
    const unsubVideo = demuxer.on('videoPacket', (pkt) => this._onVideoPacket(pkt));
    const unsubError = demuxer.on('error', (err) => this.emit('error', { code: 'DEMUX', message: err.message }));

    this._decoder.on('error', (err) => this.emit('error', { code: 'WASM', message: err.message }));
    this._decoder.on('frame', (frame) => this._onDecodedFrame(frame));

    this._cleanupFns = [unsubVideoConfig, unsubAudioConfig, unsubVideo, unsubError];
  }

  private _ensureCanvas(width: number, height: number): void {
    if (this._lastFrameWidth === width && this._lastFrameHeight === height) return;
    this._offscreenCanvas = new OffscreenCanvas(width, height);
    this._ctx = this._offscreenCanvas.getContext('2d')!;
    this._lastFrameWidth = width;
    this._lastFrameHeight = height;
  }

  async start(): Promise<void> {
    if (this._started || this._destroyed) return;
    this._started = true;
    this._startRenderLoop();
    if (this._autoPlay) {
      try {
        await this._videoEl.play();
      } catch (err) {
        console.warn('[wasm] autoplay blocked', err);
      }
    }
  }

  private _onVideoPacket(pkt: VideoPacket): void {
    if (this._destroyed || !this._ready) return;
    this._decoder.decode(pkt);
  }

  private _onDecodedFrame(frame: VideoFrame): void {
    if (this._destroyed) { frame.close(); return; }
    this._pendingFrames.push(frame);
  }

  private _startRenderLoop(): void {
    const tick = () => {
      if (this._destroyed) return;
      this._drainFrames();
      this._renderRaf = requestAnimationFrame(tick);
    };
    this._renderRaf = requestAnimationFrame(tick);
  }

  private _drainFrames(): void {
    while (this._pendingFrames.length > 0) {
      const frame = this._pendingFrames.shift()!;
      try {
        if (frame.displayWidth !== this._lastFrameWidth || frame.displayHeight !== this._lastFrameHeight) {
          this._ensureCanvas(frame.displayWidth, frame.displayHeight);
        }
        this._ctx.drawImage(frame, 0, 0);
        this._bitmap?.close();
        this._bitmap = this._offscreenCanvas.transferToImageBitmap();
        this._videoEl.srcObject = this._bitmap;
        const tsSec = frame.timestamp / 1_000_000;
        if (Math.abs(tsSec - this._videoEl.currentTime) > 0.1) {
          this._videoEl.currentTime = tsSec;
        }
      } finally {
        frame.close();
      }
    }
  }

  stop(): void {
    this._started = false;
    cancelAnimationFrame(this._renderRaf);
    try { this._videoEl.pause(); } catch { /* ignore */ }
  }

  destroy(): void {
    this._destroyed = true;
    this.stop();
    cancelAnimationFrame(this._renderRaf);
    for (const fn of this._cleanupFns) fn();
    this._cleanupFns = [];
    this._decoder.close();
    this._bitmap?.close();
    this._bitmap = null;
    this._pendingFrames.forEach((f) => f.close());
    this._pendingFrames = [];
    this._videoEl.srcObject = null;
    this._videoEl.src = '';
    this.emit('closed', undefined as any);
  }
}
