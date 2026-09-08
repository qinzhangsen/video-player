// WebCodecs VideoDecoder 渲染管线。
// 将 FLV demuxer 输出的 H.264/H.265 NALU 送入 VideoDecoder 解码，
// 解码后的 VideoFrame 绘制到 OffscreenCanvas，通过 transferToImageBitmap
// → videoEl.srcObject 显示。
//
// 数据流：
//   FlvDemuxer → WebCodecsDecoder → VideoFrame → OffscreenCanvas → ImageBitmap → <video srcObject>
//                   (hardware decode)
import type { IDemuxer } from '../demuxer/IDemuxer';
import type { VideoPacket } from '../shared/media';
import type { DecoderAssetOptions } from '../shared/protocol';
import { RenderPipelineEmitter, type RenderPipelineOptions } from './types';
import { WebCodecsDecoder } from '../decoder/WebCodecsDecoder';
import type { VideoConfig } from '../shared/media';

/**
 * WebCodecs 渲染管线：硬件解码 + OffscreenCanvas 合成。
 *
 * 适合场景：
 * - 需要逐帧处理（如截图、画框叠加、分析）
 * - MSE 不支持该编码（如某些 HEVC 变体）
 * - 需要精确控制解码时机
 *
 * 限制：
 * - 音频暂时通过 <video> 元素处理，视频轨道由 WebCodecs 主导。
 * - VideoFrame.close() 必须及时调用以释放 GPU 内存。
 */
export class WebCodecsRendererPipeline extends RenderPipelineEmitter {
  readonly mode = 'webcodecs' as const;
  readonly needsExternalVideo = false;
  readonly isMseNative = false;

  private _videoEl!: HTMLVideoElement;
  private _autoPlay: boolean;
  private _muted: boolean;
  private _decoder!: WebCodecsDecoder;
  private _offscreenCanvas!: OffscreenCanvas;
  private _ctx!: OffscreenCanvasRenderingContext2D;
  // 复用 ImageBitmap 以减少 GC 压力
  private _bitmap: ImageBitmap | null = null;
  private _ready = false;
  private _started = false;
  private _destroyed = false;
  private _lastFrameWidth = 0;
  private _lastFrameHeight = 0;
  // 帧同步：防止解码速度 > 渲染速度时帧堆积
  private _pendingFrames: VideoFrame[] = [];
  private _renderRaf = 0;
  private _ptsBase = 0;
  private _ptsScale = 1; // pts ms → video timestamp 100ns
  private _videoConfig: VideoConfig | null = null;

  constructor(options: RenderPipelineOptions = {}) {
    super();
    this._autoPlay = options.autoPlay ?? true;
    this._muted = options.muted ?? false;
    this._videoEl = options.video ?? document.createElement('video');
    this._decoder = new WebCodecsDecoder();
  }

  get videoEl(): HTMLVideoElement { return this._videoEl; }

  async init(demuxer: IDemuxer): Promise<void> {
    const unsubVideoConfig = demuxer.on('videoConfig', async (config) => {
      this._videoConfig = config;
      this.emit('videoConfig', config);
      // 根据分辨率创建 OffscreenCanvas
      this._ensureCanvas(config.codedWidth, config.codedHeight);
      await this._initDecoder(config);
    });
    const unsubAudioConfig = demuxer.on('audioConfig', (config) => {
      this.emit('audioConfig', config);
    });
    const unsubVideo = demuxer.on('videoPacket', (pkt) => this._onVideoPacket(pkt));
    const unsubError = demuxer.on('error', (err) => this.emit('error', { code: 'DEMUX', message: err.message }));

    // decoder 错误向上传递
    this._decoder.on('error', (err) => this.emit('error', { code: 'WEBCODECS', message: err.message }));
    this._decoder.on('frame', (frame) => this._onDecodedFrame(frame));

    // Cleanup 注册到实例上，destroy 时统一移除
    this._cleanupFns = [unsubVideoConfig, unsubAudioConfig, unsubVideo, unsubError];
  }

  private _cleanupFns: (() => void)[] = [];

  private _ensureCanvas(width: number, height: number): void {
    if (this._lastFrameWidth === width && this._lastFrameHeight === height) return;
    this._offscreenCanvas = new OffscreenCanvas(width, height);
    this._ctx = this._offscreenCanvas.getContext('2d')!;
    this._lastFrameWidth = width;
    this._lastFrameHeight = height;
  }

  private async _initDecoder(config: VideoConfig): Promise<void> {
    if (this._ready) return;
    await this._decoder.configure(config);
    this._ready = true;
    // MSE videoEl 不需要 muted，WebCodecs 解码的帧通过 srcObject 注入
    this._videoEl.muted = this._muted;
    this._videoEl.playsInline = true;
    this.emit('ready');
  }

  async start(): Promise<void> {
    if (this._started || this._destroyed) return;
    this._started = true;
    this._startRenderLoop();
    if (this._autoPlay) {
      try {
        await this._videoEl.play();
      } catch (err) {
        console.warn('[webcodecs] autoplay blocked', err);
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
        // 确保 canvas 尺寸匹配
        if (frame.displayWidth !== this._lastFrameWidth || frame.displayHeight !== this._lastFrameHeight) {
          this._ensureCanvas(frame.displayWidth, frame.displayHeight);
        }
        this._ctx.drawImage(frame, 0, 0);
        // 复用 bitmap：先关闭旧的
        this._bitmap?.close();
        this._bitmap = this._offscreenCanvas.transferToImageBitmap();
        // videoEl.srcObject 更新会自动渲染新帧
        this._videoEl.srcObject = this._bitmap;
        // 通知 videoEl 当前帧的 pts
        // VideoFrame.timestamp 是微秒，videoEl.currentTime 是秒
        const tsSec = frame.timestamp / 1_000_000;
        // 仅当新帧 pts 大幅落后时才 seek，避免过度打断播放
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
