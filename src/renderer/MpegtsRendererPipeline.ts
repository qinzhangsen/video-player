/**
 * MSE 渲染管线 —— 基于 mpegts.js 的实现。
 *
 * 与原 MseRendererPipeline(自己写 fMP4 muxer / 手动 appendBuffer 到 MediaSource)的差别:
 * - WS-FLV 流的解复用 + fMP4 mux + MediaSource 喂数据全部交给 mpegts.js。
 * - 整个传输(WebSocket 连接)也由 mpegts.js 内部管理,所以这个管线声明 ownsTransport = true,
 *   MonitorSlot 不会为它创建 TransportWorkerClient,直接调用 pipeline.load(source)。
 * - 我们只负责把 mpegts.js 的事件(MEDIA_INFO / ERROR / STATISTICS_INFO / RECOVERED_EARLY_EOF)
 *   翻译成 RenderPipeline 的统一事件接口,并通过 `state` 事件外露生命周期。
 *
 * mpegts.js 1.8.x 在 Chromium / Firefox 上原生支持 H.264 和 H.265(后者需要浏览器硬件支持,
 *   旧 Edge 或部分 Linux Chrome 可能不可用 —— isSupported() / getFeatureList() 会报告)。
 *
 * 仅支持 ws-flv / http-flv / https-flv 这类 FLV 直传协议;其他 protocol
 *   (webrtc / ws-h264 / ws-h265 自家裸流)继续走 WebCodecs/WASM 管线。
 */

import mpegts from 'mpegts.js';
import type { SourceOptions } from '../shared/protocol';
import type { VideoConfig, VideoPacket, AudioConfig, AudioPacket } from '../shared/media';
import {
  type RenderPipeline,
  type RenderPipelineStats,
  type RenderTarget,
  type RenderStatus,
  RenderPipelineEmitter,
} from './types';
import { ErrorCode, classifyError } from '../shared/error-code';
import { slotIdJitterMs } from '../shared/jitter';

interface PlaceholderConfig {
  fill: string;
}

/** Stable per-slot identifier; used by the connection watchdog for jittered retries. */
export interface MpegtsRendererPipelineOptions {
  slotId?: string;
}

export class MpegtsRendererPipeline extends RenderPipelineEmitter implements RenderPipeline {
  readonly backend = 'mse' as const;

  /**
   * 关键字段:声明这条管线自己管理传输(WebSocket 握手、FLV 字节接收、fMP4 mux、
   * MediaSource 喂数据全部在 mpegts.js 内部完成)。MonitorSlot 会跳过 TransportWorkerClient
   * 的创建,直接调用 load(source) 即可。
   */
  readonly ownsTransport = true;

  private player: mpegts.Player | null = null;
  private video: HTMLVideoElement | null = null;
  private readonly slotId: string;

  private fitMode: 'contain' | 'stretch' = 'contain';

  private placeholder: PlaceholderConfig | null = null;
  private attached = false;
  private disposed = false;
  private state: RenderStatus = 'idle';
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;

  private stats: RenderPipelineStats = {
    backend: 'mse',
    rendered: false,
    fps: 0,
    dropped: 0,
    bufferAheadSec: 0,
  };

  // mpegts.js 没有原生 fps,但 STATISTICS_INFO 里有 decodedFrames / droppedFrames;
  // 我们按时间差估算。
  private lastDecodedFrames = 0;
  private lastDecodedAt = 0;
  private lastDropped = 0;

  constructor(opts: MpegtsRendererPipelineOptions = {}) {
    super();
    this.slotId = opts.slotId ?? 'mse-unknown';
  }

  // ---------- lifecycle ----------

  async attach(target: RenderTarget): Promise<void> {
    if (this.disposed) throw new Error('MpegtsRendererPipeline: disposed');
    if (target.kind !== 'video') {
      throw new Error('MpegtsRendererPipeline only supports target.kind === "video"');
    }
    if (this.attached) throw new Error('MpegtsRendererPipeline: already attached');
    this.video = target.video;
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.autoplay = true;
    this.video.controls = false;
    this.video.disablePictureInPicture = true;
    try { this.video.load(); } catch { /* ignore */ }
    this.attached = true;
    this.setState('idle');
  }

  detach(): void {
    if (!this.attached) return;
    this.unload();
    const v = this.video;
    if (v) {
      try { v.pause(); } catch { /* ignore */ }
      try { v.removeAttribute('src'); } catch { /* ignore */ }
      try { v.load(); } catch { /* ignore */ }
    }
    this.video = null;
    this.attached = false;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearWatchdog();
    this.detach();
    this.removeAllListeners();
  }

  /**
   * 启动播放:mpegts.js 自己负责传输,这里只配置 player 并 load()。
   * 仅支持 FLV(ws/http/https)。其他协议应该走 WebCodecs / WASM 管线。
   */
  load(source: SourceOptions): void {
    if (this.disposed) return;
    if (!this.video) {
      this.emitFatal(ErrorCode.TARGET_INVALID, 'load() called before attach()');
      return;
    }

    if (!mpegts.isSupported()) {
      this.emitFatal(ErrorCode.MEDIA_SOURCE_UNSUPPORTED,
        `mpegts.js is not supported in this browser (v${mpegts.version})`);
      return;
    }

    if (!isFlvLikeProtocol(source.protocol)) {
      this.emitFatal(ErrorCode.PROTOCOL_UNSUPPORTED,
        `MpegtsRendererPipeline only supports ws-flv / http-flv / https-flv, got ${source.protocol}`);
      return;
    }

    // 已经有一个 player 在跑,先清掉再开新的(replace 语义)。
    this.unload();

    this.setState('connecting');

    const mediaDataSource: mpegts.MediaDataSource = {
      type: 'flv',
      url: source.url,
      isLive: true,
      cors: true,
      withCredentials: false,
      hasAudio: false, // 当前 demo 链接仅含视频;若以后需要音频,改成 source.hasAudio ?? true 并同步 av 轨道
      hasVideo: true,
    };

    const config: mpegts.Config = {
      enableWorker: true,           // 解复用放进 Worker,降低主线程抖动
      enableWorkerForMSE: true,     // SourceBuffer 喂数据也走 Worker
      enableStashBuffer: false,      // 直播开 stash buffer 抗网络抖动;低延迟场景可以 false
      stashInitialSize: 256,        // KB
      isLive: true,
      liveBufferLatencyChasing: true,
      liveBufferLatencyMinRemain: 0.1,
      liveBufferLatencyMaxLatency: 0.5,
      // H.265 + MSE 在某些浏览器上 MSE 不收,先试一次;不行再走 WebCodecs/WASM。
      autoCleanupSourceBuffer: true,
      autoCleanupMaxBackwardDuration: 30,
      autoCleanupMinBackwardDuration: 10,
      fixAudioTimestampGap: false,  // 纯视频不需要
      deferLoadAfterSourceOpen: true,
    };

    let player: mpegts.Player;
    try {
      player = mpegts.createPlayer(mediaDataSource, config);
    } catch (err) {
      this.emitFatal(ErrorCode.WS_FLV_HANDSHAKE_FAILED,
        err instanceof Error ? err.message : String(err), err);
      return;
    }

    player.attachMediaElement(this.video);
    player.on(mpegts.Events.MEDIA_INFO, (mediaInfo: unknown) => {
      this.stats.rendered = true;
      this.emit('configured', { backend: this.backend });
      this.emit('playing', undefined);
      this.setState('playing');
      // 顺手把 codec 信息打到日志,排查 H.265 不出图时方便定位
      const mi = mediaInfo as { mimeType?: string; duration?: number } | undefined;
      if (mi?.mimeType) {
        // 不算 error,只是诊断
        console.info(`[${this.backend}] media info:`, mi.mimeType, 'duration=', mi.duration);
      }
    });
    player.on(mpegts.Events.ERROR, (errType, errDetail, errInfo) => {
      // errType ∈ ErrorTypes (NETWORK_ERROR / MEDIA_ERROR / OTHER_ERROR)
      // errDetail ∈ ErrorDetails (NETWORK_TIMEOUT / MEDIA_FORMAT_ERROR / MEDIA_CODEC_UNSUPPORTED ...)
      // errInfo 含 { errCode, errMsg, url, ... }
      const info = (errInfo ?? {}) as { errCode?: number; errMsg?: string; url?: string };
      const code = classifyMpegtsError(errType as string, errDetail as string, info.errCode);
      const message =
        `errType=${errType} errDetail=${errDetail}` +
        (info.errMsg ? ` errMsg="${info.errMsg}"` : '') +
        (typeof info.errCode === 'number' ? ` errCode=${info.errCode}` : '') +
        (info.url ? ` url=${info.url}` : '');
      this.emitStructured(code, message, info, classifyError(code) === 'fatal');
    });
    player.on(mpegts.Events.LOADING_COMPLETE, () => {
      // 直播流不应触发 LOADING_COMPLETE;若触发了说明服务端断流或 FLV 头标记结束。
      const code = ErrorCode.WS_FLV_EOF_UNEXPECTED;
      this.emitStructured(code,
        'FLV stream ended unexpectedly (LOADING_COMPLETE on a live stream)',
        undefined, false);
    });
    player.on(mpegts.Events.RECOVERED_EARLY_EOF, () => {
      // mpegts.js 自行恢复了 early EOF,不需要外层介入。
    });
    player.on(mpegts.Events.STATISTICS_INFO, (s: unknown) => {
      this.applyStats(s);
    });

    try {
      player.load();
    } catch (err) {
      this.emitFatal(ErrorCode.WS_FLV_HANDSHAKE_FAILED,
        err instanceof Error ? err.message : String(err), err);
      return;
    }
    this.player = player;
  }

  /** 暂停并销毁 player。MonitorSlot.pause() 在 ownsTransport 管线上一并触发。 */
  unload(): void {
    if (!this.player) return;
    const p = this.player;
    this.player = null;
    try { p.pause(); } catch { /* ignore */ }
    try { p.unload(); } catch { /* ignore */ }
    try { p.detachMediaElement(); } catch { /* ignore */ }
    try { p.destroy(); } catch { /* ignore */ }
    this.clearWatchdog();
  }

  // ---------- input (no-op for self-managed pipelines) ----------

  // mpegts.js 自己解复用,所以这几个方法都是 no-op;但必须保留实现以满足 RenderPipeline 接口。
  feedVideoConfig(_config: VideoConfig): void { /* mpegts.js 内部处理 */ }
  feedVideoPacket(_packet: VideoPacket): void { /* mpegts.js 内部处理 */ }
  feedAudioConfig(_config: AudioConfig): void { /* mpegts.js 内部处理 */ }
  feedAudioPacket(_packet: AudioPacket): void { /* mpegts.js 内部处理 */ }

  // ---------- render ----------

  resize(size: { w: number; h: number }): void {
    if (!this.video) return;
    this.video.style.width = `${size.w}px`;
    this.video.style.height = `${size.h}px`;
    this.applyObjectFit();
  }

  setFitMode(mode: 'contain' | 'stretch'): void {
    this.fitMode = mode;
    this.applyObjectFit();
  }

  renderPlaceholder(status: RenderStatus): void {
    if (!this.video) return;
    const fill = placeholderColor(status);
    if (this.placeholder?.fill === fill) return;
    this.placeholder = { fill };
    this.video.style.background = fill;
  }

  getStats(): RenderPipelineStats {
    // 估算 fps + 累计 drop
    this.stats.bufferAheadSec = this.computeBufferAhead();
    return { ...this.stats };
  }

  // ---------- internals ----------

  private applyObjectFit(): void {
    if (!this.video) return;
    this.video.style.objectFit = this.fitMode === 'stretch' ? 'fill' : 'contain';
  }

  private computeBufferAhead(): number {
    if (!this.video) return 0;
    const v = this.video;
    const buf = v.buffered;
    const ct = v.currentTime;
    let maxAhead = 0;
    for (let i = 0; i < buf.length; i++) {
      const s = buf.start(i);
      const e = buf.end(i);
      if (ct >= s && ct <= e) maxAhead = Math.max(maxAhead, e - ct);
    }
    return maxAhead;
  }

  private applyStats(s: unknown): void {
    const stats = s as {
      decodedFrames?: number;
      droppedFrames?: number;
    };
    const now = performance.now();
    const decoded = stats.decodedFrames ?? 0;
    if (this.lastDecodedAt === 0) {
      this.lastDecodedAt = now;
      this.lastDecodedFrames = decoded;
    } else if (now - this.lastDecodedAt >= 1000) {
      const dt = (now - this.lastDecodedAt) / 1000;
      this.stats.fps = (decoded - this.lastDecodedFrames) / dt;
      this.lastDecodedFrames = decoded;
      this.lastDecodedAt = now;
    }
    const dropped = stats.droppedFrames ?? 0;
    if (dropped > this.lastDropped) {
      this.stats.dropped += dropped - this.lastDropped;
      this.lastDropped = dropped;
    }
  }

  /**
   * Authoritative state emission. Routes through `state` (new) and the legacy
   * `buffering` / `playing` channels so existing UI keeps working.
   */
  private setState(next: RenderStatus, error?: import('../shared/error-code').PipelineError): void {
    if (this.state === next && !error) return;
    this.state = next;
    this.emit('state', { status: next, error });
    if (next === 'buffering') this.emit('buffering', undefined);
    if (next === 'playing') this.emit('playing', undefined);
  }

  private emitFatal(code: ErrorCode, message: string, detail?: unknown): void {
    this.emitStructured(code, message, detail, true);
  }

  private emitStructured(code: ErrorCode, message: string, detail: unknown | undefined, fatal: boolean): void {
    const error: import('../shared/error-code').PipelineError = {
      code,
      severity: classifyError(code),
      message,
      detail,
    };
    const payload = { code, severity: error.severity, fatal, message, detail };
    if (fatal) {
      this.setState('error', error);
    } else {
      // 非致命错误:进 reconnecting 状态,UI 可选择重新触发拉流
      this.setState('reconnecting', error);
    }
    this.emit('error', payload);
    if (fatal) {
      this.scheduleFirstFrameWatch();
    }
  }

  /**
   * After a fatal error we let the caller drive recovery; meanwhile arm a
   * watchdog so a hung player doesn't keep the slot at `error` forever if
   * the surrounding hqVideoPlayer decides to retry.
   */
  private scheduleFirstFrameWatch(): void {
    this.clearWatchdog();
    const jitter = slotIdJitterMs(this.slotId, 200);
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      if (this.state === 'error') this.setState('frozen');
    }, 5000 + jitter);
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }
}

function isFlvLikeProtocol(protocol: string): boolean {
  return protocol === 'ws-flv' || protocol === 'http-flv' || protocol === 'https-flv';
}

function placeholderColor(status: RenderStatus): string {
  switch (status) {
    case 'idle': return '#1f2933';
    case 'paused': return '#2c3340';
    case 'error': return '#3a1d1d';
    case 'no-signal': return '#222';
    case 'reconnecting': return '#1c2733';
    case 'frozen': return '#3a2a1d';
    case 'buffering': return '#1c2733';
    case 'connecting': return '#1c2733';
    case 'playing': return '#000';
    default: return '#000';
  }
}

/**
 * Best-effort mapping from mpegts.js error codes to our internal enum.
 * mpegts.js 不保证 errCode 跨版本稳定,所以这里优先匹配 errDetail 字符串,
 * 仅当无法识别时回退到 errCode 数字。
 */
function classifyMpegtsError(errType: string, errDetail: string, errCode?: number): ErrorCode {
  const detail = String(errDetail ?? '').toLowerCase();
  if (detail.includes('network_timeout') || errCode === -23301) {
    return ErrorCode.WS_FLV_NETWORK_TIMEOUT;
  }
  if (detail.includes('network_error') || detail.includes('connect')) {
    return ErrorCode.WS_FLV_CONNECT_FAILED;
  }
  if (detail.includes('media_format') || detail.includes('format_error')) {
    return ErrorCode.WS_FLV_DECODE_ERROR;
  }
  if (detail.includes('media_codec')) {
    return ErrorCode.WS_FLV_DECODE_ERROR;
  }
  if (errType === 'NETWORK_ERROR') {
    return ErrorCode.WS_FLV_CONNECT_FAILED;
  }
  if (errType === 'MEDIA_ERROR') {
    return ErrorCode.WS_FLV_DECODE_ERROR;
  }
  return ErrorCode.WS_FLV_CONNECT_FAILED;
}
