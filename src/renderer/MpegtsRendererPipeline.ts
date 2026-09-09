/**
 * MSE 渲染管线 —— 基于 mpegts.js 的实现。
 *
 * 与原 MseRendererPipeline(自己写 fMP4 muxer / 手动 appendBuffer 到 MediaSource)的差别:
 * - WS-FLV 流的解复用 + fMP4 mux + MediaSource 喂数据全部交给 mpegts.js。
 * - 整个传输(WebSocket 连接)也由 mpegts.js 内部管理,所以这个管线声明 ownsTransport = true,
 *   MonitorSlot 不会为它创建 TransportWorkerClient,直接调用 pipeline.load(source)。
 * - 我们只负责把 mpegts.js 的事件(MEDIA_INFO / ERROR / STATISTICS_INFO / RECOVERED_EARLY_EOF)
 *   翻译成 RenderPipeline 的统一事件接口。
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
  RenderPipelineEmitter,
} from './types';

interface PlaceholderConfig {
  fill: string;
}

export class MpegtsRendererPipeline extends RenderPipelineEmitter implements RenderPipeline {
  readonly backend = 'mse' as const;

  /**
   * 关键字段:声明这条管线自己管理传输(WebSocket 握手、FLV 字节接收、fMP4 muxer、
   * MediaSource 喂数据全部在 mpegts.js 内部完成)。MonitorSlot 会跳过 TransportWorkerClient
   * 的创建,直接调用 load(source) 即可。
   */
  readonly ownsTransport = true;

  private player: mpegts.Player | null = null;
  private video: HTMLVideoElement | null = null;

  private fitMode: 'contain' | 'stretch' = 'contain';

  private placeholder: PlaceholderConfig | null = null;
  private attached = false;
  private disposed = false;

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
      this.emit('error', {
        code: 'MPEGTS_NOT_ATTACHED',
        fatal: true,
        message: 'load() called before attach()',
      });
      return;
    }

    if (!mpegts.isSupported()) {
      this.emit('error', {
        code: 'MPEGTS_UNSUPPORTED',
        fatal: true,
        message: `mpegts.js is not supported in this browser (v${mpegts.version})`,
      });
      return;
    }

    if (!isFlvLikeProtocol(source.protocol)) {
      this.emit('error', {
        code: 'MPEGTS_PROTOCOL_UNSUPPORTED',
        fatal: true,
        message: `MpegtsRendererPipeline only supports ws-flv / http-flv / https-flv, got ${source.protocol}`,
      });
      return;
    }

    // 已经有一个 player 在跑,先清掉再开新的(replace 语义)。
    this.unload();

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
      liveBufferLatencyMinRemain: 0.3,
      liveBufferLatencyMaxLatency: 1.5,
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
      this.emit('error', {
        code: 'MPEGTS_CREATE',
        fatal: true,
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    player.attachMediaElement(this.video);
    player.on(mpegts.Events.MEDIA_INFO, (mediaInfo: unknown) => {
      this.stats.rendered = true;
      this.emit('configured', { backend: this.backend });
      this.emit('playing', undefined);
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
      this.emit('error', {
        code: `MPEGTS_${errType}_${errDetail}`,
        fatal: true,
        message:
          `errType=${errType} errDetail=${errDetail}` +
          (info.errMsg ? ` errMsg="${info.errMsg}"` : '') +
          (typeof info.errCode === 'number' ? ` errCode=${info.errCode}` : '') +
          (info.url ? ` url=${info.url}` : ''),
      });
    });
    player.on(mpegts.Events.LOADING_COMPLETE, () => {
      // 直播流不应触发 LOADING_COMPLETE;若触发了说明服务端断流或 FLV 头标记结束。
      this.emit('error', {
        code: 'MPEGTS_EOF',
        fatal: false,
        message: 'FLV stream ended unexpectedly (LOADING_COMPLETE on a live stream)',
      });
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
      this.emit('error', {
        code: 'MPEGTS_LOAD',
        fatal: true,
        message: err instanceof Error ? err.message : String(err),
      });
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

  renderPlaceholder(status: 'idle' | 'paused' | 'error' | 'no-signal' | 'buffering'): void {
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
}

function isFlvLikeProtocol(protocol: string): boolean {
  return protocol === 'ws-flv' || protocol === 'http-flv' || protocol === 'https-flv';
}

function placeholderColor(status: 'idle' | 'paused' | 'error' | 'no-signal' | 'buffering'): string {
  switch (status) {
    case 'idle': return '#1f2933';
    case 'paused': return '#2c3340';
    case 'error': return '#3a1d1d';
    case 'no-signal': return '#222';
    case 'buffering': return '#1c2733';
    default: return '#000';
  }
}
