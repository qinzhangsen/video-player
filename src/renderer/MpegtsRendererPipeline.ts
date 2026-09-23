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
import { AudioEngine } from '../audio/AudioEngine';
import { DecoderWorkerClient } from '../core/DecoderWorkerClient';
import type { DecoderAssetOptions, SourceOptions } from '../shared/protocol';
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
import { placeholderColor } from './utils/pipeline-utils';

interface PlaceholderConfig {
  fill: string;
}

/**
 * The workspace fork of mpegts.js exposes these fields at runtime. Keep the
 * narrow compatibility types here so declaration builds also work when an
 * older copy of mpegts.js is present in node_modules.
 */
interface ExternalAudioConfig {
  codec: 'pcma' | 'pcmu';
  sampleRate: number;
  channelCount: number;
}

interface ExternalAudioPacket extends ExternalAudioConfig {
  pts: number;
  dts: number;
  duration: number;
  data: ArrayBuffer;
}

interface ExternalAudioConfigOptions {
  enableExternalAudio?: boolean;
  externalAudioSampleRate?: number;
}

interface ExternalAudioEvents {
  EXTERNAL_AUDIO_CONFIG: string;
  EXTERNAL_AUDIO_DATA: string;
  EXTERNAL_AUDIO_RESET: string;
}

/** 稳定的槽位标识；连接看门狗用它计算带抖动的重试延迟。 */
export interface MpegtsRendererPipelineOptions {
  slotId?: string;
  /** 直播延迟目标（秒）。 */
  videoBuffer?: number;
  isLive?: boolean;
  audio?: AudioEngine;
  /** G.711 使用的 Jessibuca decoder.js / decoder.wasm 地址。 */
  assets?: DecoderAssetOptions;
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
  private readonly videoBuffer: number;
  private readonly isLive: boolean;
  private readonly audio: AudioEngine;
  private readonly assets?: DecoderAssetOptions;
  private externalAudioDecoder: DecoderWorkerClient | null = null;
  private externalAudioConfig: AudioConfig | null = null;
  private hybridAudio = false;
  private hybridAudioReady = false;
  private audioGeneration = 0;
  private pendingAudio: AudioPacket[] = [];
  private videoFrameCallbackId: number | null = null;
  private videoClockTimer: ReturnType<typeof setInterval> | null = null;
  private lastObservedVideoTime = -1;
  private lastVideoClockPublishedAt = -Infinity;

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

  private readonly handleVideoWaiting = (): void => {
    if (this.hybridAudio) this.audio.suspendMediaClock();
  };

  private readonly handleVideoPlaying = (): void => {
    if (this.hybridAudio) this.publishVideoClock(this.video?.currentTime ?? 0, 0, performance.now(), true);
  };

  constructor(opts: MpegtsRendererPipelineOptions = {}) {
    super();
    this.slotId = opts.slotId ?? 'mse-unknown';
    this.videoBuffer = Math.min(Math.max(opts.videoBuffer ?? 1, 0.05), 30);
    this.isLive = opts.isLive ?? true;
    this.audio = opts.audio ?? new AudioEngine();
    this.assets = opts.assets;
  }

  // ---------- 生命周期 ----------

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
    try { this.video.load(); } catch { /* 忽略 */ }
    this.audio.attachNativeMedia(this.video);
    this.audio.setDefaultPath('native');
    this.video.addEventListener('waiting', this.handleVideoWaiting);
    this.video.addEventListener('seeking', this.handleVideoWaiting);
    this.video.addEventListener('playing', this.handleVideoPlaying);
    this.video.addEventListener('seeked', this.handleVideoPlaying);
    this.attached = true;
    this.setState('idle');
  }

  detach(): void {
    if (!this.attached) return;
    this.unload();
    const v = this.video;
    if (v) {
      v.removeEventListener('waiting', this.handleVideoWaiting);
      v.removeEventListener('seeking', this.handleVideoWaiting);
      v.removeEventListener('playing', this.handleVideoPlaying);
      v.removeEventListener('seeked', this.handleVideoPlaying);
      try { v.pause(); } catch { /* 忽略 */ }
      try { v.removeAttribute('src'); } catch { /* 忽略 */ }
      try { v.load(); } catch { /* 忽略 */ }
    }
    this.video = null;
    this.audio.detachNativeMedia(v ?? undefined);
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

    if (source.receiveAudio === true && !hasExternalAudioEvents()) {
      this.emitFatal(
        ErrorCode.WS_FLV_DECODE_ERROR,
        `Loaded mpegts.js v${mpegts.version} without workspace G.711 support; `
          + 'rebuild packages/mpegts.js and restart the dev server',
      );
      return;
    }

    // 已经有一个 player 在跑,先清掉再开新的(replace 语义)。
    this.unload();

    this.setState('connecting');

    // AAC/MP3 继续使用 video 原生音轨；若 fork 在 FLV 中识别到 G.711，
    // EXTERNAL_AUDIO_CONFIG 事件会自动切到 Jessibuca FFmpeg-WASM 音频链路。
    this.audio.setDefaultPath('native');
    const audioGeneration = this.audioGeneration;

    const mediaDataSource: mpegts.MediaDataSource = {
      type: 'flv',
      url: source.url,
      isLive: this.isLive,
      cors: true,
      withCredentials: false,
      hasVideo: true,
      // `hasAudio` describes the tracks advertised by the FLV stream; it is
      // not an audio playback preference. When audio is enabled, leave it
      // unset so mpegts.js can use the FLV header/tags. For video-only mode,
      // explicitly ignore any audio tags to keep the MSE path video-only.
      ...(source.receiveAudio === true ? {} : { hasAudio: false }),
    };

    const config: mpegts.Config & ExternalAudioConfigOptions = {
      enableWorker: true,
      enableWorkerForMSE: true,     // SourceBuffer 喂数据也走 Worker
      // 本地 mpegts.js fork 自动识别 SoundFormat 7/8，并通过事件输出 G.711。
      enableExternalAudio: source.receiveAudio === true,
      externalAudioSampleRate: 8000,
      // 音视频直播也保留一个小型 IO stash，吸收 WebSocket 到包抖动。
      // AAC 原生音轨可以跟随 MSE 追赶；fork 识别到外置 G.711 后会动态关闭直接 seek，
      // 避免连续 PCM 因视频 currentTime 跳变而被反复截断。
      enableStashBuffer: true,
      stashInitialSize: 512,        // KB
      isLive: this.isLive,
      liveBufferLatencyChasing: this.isLive,
      liveBufferLatencyMinRemain: this.videoBuffer / 2,
      liveBufferLatencyMaxLatency: this.videoBuffer,
      // H.265 + MSE 在某些浏览器上 MSE 不收,先试一次;不行再走 WebCodecs/WASM。
      autoCleanupSourceBuffer: true,
      // 音频开启后补齐不连续的时间戳间隙，避免 AAC 断续和音画同步抖动。
      fixAudioTimestampGap: true,
      deferLoadAfterSourceOpen: true,
      headers: source.headers,
    };

    let player: mpegts.Player;
    try {
      player = mpegts.createPlayer(mediaDataSource, config);
    } catch (err) {
      this.stopHybridAudio();
      this.emitFatal(ErrorCode.WS_FLV_HANDSHAKE_FAILED,
        err instanceof Error ? err.message : String(err), err);
      return;
    }

    player.attachMediaElement(this.video);
    const events = mpegts.Events as mpegts.Events & ExternalAudioEvents;
    player.on(events.EXTERNAL_AUDIO_CONFIG, (config: ExternalAudioConfig) => {
      this.handleExternalAudioConfig(config, audioGeneration);
    });
    player.on(events.EXTERNAL_AUDIO_DATA, (packet: ExternalAudioPacket) => {
      this.handleExternalAudioPacket(packet, audioGeneration);
    });
    player.on(events.EXTERNAL_AUDIO_RESET, () => {
      this.resetExternalAudio(audioGeneration);
    });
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
      // errType 属于 ErrorTypes（NETWORK_ERROR / MEDIA_ERROR / OTHER_ERROR）
      // errDetail 属于 ErrorDetails（NETWORK_TIMEOUT / MEDIA_FORMAT_ERROR / MEDIA_CODEC_UNSUPPORTED 等）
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
    this.startVideoClock();

    try {
      player.load();
    } catch (err) {
      this.stopHybridAudio();
      try { player.detachMediaElement(); } catch { /* 忽略 */ }
      try { player.destroy(); } catch { /* 忽略 */ }
      this.emitFatal(ErrorCode.WS_FLV_HANDSHAKE_FAILED,
        err instanceof Error ? err.message : String(err), err);
      return;
    }
    this.player = player;
  }

  /** 暂停并销毁 player。MonitorSlot.pause() 在 ownsTransport 管线上一并触发。 */
  unload(): void {
    this.stopHybridAudio();
    if (!this.player) return;
    const p = this.player;
    this.player = null;
    try { p.pause(); } catch { /* 忽略 */ }

    // 延迟销毁，给 Worker 线程留出清理时间，避免其在 MediaSource 关闭后
    // 仍尝试访问 SourceBuffer.buffered（mpegts.js 内部竞态）。
    const delayMs = 100;
    setTimeout(() => {
      try { p.unload(); } catch { /* 忽略 */ }
      try { p.detachMediaElement(); } catch { /* 忽略 */ }
      try { p.destroy(); } catch { /* 忽略 */ }
    }, delayMs);

    this.clearWatchdog();
  }

  /** 暂停 */
  pause(): void {
    if (!this.player) return;
    try {
      this.player.pause();
      if (this.hybridAudio) this.audio.suspendMediaClock();
      this.setState('paused');
    } catch { /* ignore */ }
  }

  /** 恢复播放 */
  async resume(): Promise<void> {
    if (!this.player) return;
    try {
      const p = this.player.play();
      if (p && typeof (p as Promise<unknown>).then === 'function') {
        await (p as Promise<void>).catch(() => {});
      }
    } catch { /* ignore */ }
    this.startVideoClock();
    if (this.hybridAudio && this.video) {
      this.publishVideoClock(this.video.currentTime, 0, performance.now(), true);
    }
    this.setState('playing');
  }

  // ---------- 输入（自管理管线为空操作） ----------

  // mpegts.js 自己解复用,所以这几个方法都是 no-op;但必须保留实现以满足 RenderPipeline 接口。
  feedVideoConfig(_config: VideoConfig): void { /* mpegts.js 内部处理 */ }
  feedVideoPacket(_packet: VideoPacket): void { /* mpegts.js 内部处理 */ }
  feedAudioConfig(_config: AudioConfig): void { /* mpegts.js 内部处理 */ }
  feedAudioPacket(_packet: AudioPacket): void { /* mpegts.js 内部处理 */ }

  // ---------- 渲染 ----------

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

  // ---------- 内部实现 ----------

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
   * 发出权威状态事件。通过新的 `state` 和旧版 `buffering` / `playing` 通道分发，
   * 以保持现有 UI 正常工作。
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
   * 发生致命错误后由调用方驱动恢复；同时启动看门狗，
   * 避免外围 hqVideoPlayer 决定重试时卡死的播放器永远停留在 `error`。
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

  // ---------- MSE 视频 + G.711 WebAudio 混合路径 ----------

  private handleExternalAudioConfig(config: ExternalAudioConfig, generation: number): void {
    if (generation !== this.audioGeneration) return;
    const audioConfig: AudioConfig = {
      codec: config.codec,
      sampleRate: config.sampleRate,
      numberOfChannels: config.channelCount,
    };
    this.externalAudioConfig = audioConfig;
    this.hybridAudio = true;
    this.hybridAudioReady = false;
    this.audio.setDefaultPath('wasm');
    if (this.audio.currentPath !== 'wasm') {
      if (this.audio.currentPath !== 'disabled') {
        this.emitAudioError(
          'G.711 playback requires audioMode "auto" or "wasm"; video will continue without audio',
        );
      }
      return;
    }
    this.audio.suspendMediaClock();
    void this.configureHybridAudio(audioConfig, generation);
  }

  private async configureHybridAudio(config: AudioConfig, generation: number): Promise<void> {
    if (config.codec !== 'pcma' && config.codec !== 'pcmu') return;
    this.hybridAudioReady = false;
    try {
      const outputSampleRate = await this.audio.configure(config);
      if (generation !== this.audioGeneration || !this.hybridAudio) return;
      if (this.audio.currentPath !== 'wasm' || outputSampleRate <= 0) {
        this.pendingAudio = [];
        return;
      }
      const decoder = this.ensureExternalAudioDecoder(generation);
      decoder.configureAudio(config, outputSampleRate, this.assets);
      this.hybridAudioReady = true;
      const queued = this.pendingAudio;
      this.pendingAudio = [];
      for (const packet of queued) this.decodeHybridAudio(packet);
    } catch (error) {
      this.pendingAudio = [];
      this.emitAudioError(
        error instanceof Error ? error.message : String(error),
        error,
      );
    }
  }

  private handleExternalAudioPacket(packet: ExternalAudioPacket, generation: number): void {
    if (generation !== this.audioGeneration || !this.hybridAudio) return;
    const audioPacket: AudioPacket = {
      type: 'audio',
      isKeyFrame: false,
      pts: packet.pts,
      dts: packet.dts,
      duration: packet.duration,
      data: packet.data,
    };
    if (!this.hybridAudioReady) {
      this.pendingAudio.push(audioPacket);
      // 最多保留约一秒语音，AudioContext 初始化过慢时优先保证直播低延迟。
      if (this.pendingAudio.length > 64) this.pendingAudio.shift();
      return;
    }
    this.decodeHybridAudio(audioPacket);
  }

  private resetExternalAudio(generation: number): void {
    if (generation !== this.audioGeneration || !this.externalAudioConfig) return;
    this.hybridAudioReady = false;
    this.pendingAudio = [];
    this.externalAudioDecoder?.reset();
    this.audio.reset();
    void this.configureHybridAudio(this.externalAudioConfig, generation);
  }

  private decodeHybridAudio(packet: AudioPacket): void {
    try {
      this.externalAudioDecoder?.decodeAudio(packet);
    } catch (error) {
      this.emitAudioError(error instanceof Error ? error.message : String(error), error);
    }
  }

  /**
   * MSE 只负责视频；G.711 原始包复用项目的共享解码 Worker，在其中调用
   * Jessibuca AudioDecoder(FFmpeg + libswresample)，主线程只接收 Float32 PCM。
   */
  private ensureExternalAudioDecoder(generation: number): DecoderWorkerClient {
    if (this.externalAudioDecoder) return this.externalAudioDecoder;
    this.externalAudioDecoder = new DecoderWorkerClient(`${this.slotId}-mse-audio`, {
      onAudio: (frame) => {
        if (generation !== this.audioGeneration || !this.hybridAudio) return;
        this.audio.enqueue(frame);
      },
      onError: (error) => {
        if (generation !== this.audioGeneration || !this.hybridAudio) return;
        this.emitAudioError(error.message, error);
      },
    });
    return this.externalAudioDecoder;
  }

  private startVideoClock(): void {
    const video = this.video;
    if (!video || this.videoFrameCallbackId !== null || this.videoClockTimer !== null) return;
    if (typeof video.requestVideoFrameCallback === 'function') {
      const tick: VideoFrameRequestCallback = (now, metadata) => {
        this.videoFrameCallbackId = null;
        if (!this.video) return;
        if (Number.isFinite(metadata.mediaTime)) {
          this.emit('frame', { pts: metadata.mediaTime * 1000, duration: 0 });
        }
        if (this.hybridAudio) {
          // expectedDisplayTime 与 now 同属 performance 时间轴；换算成 AudioContext 偏移后，
          // 音频锚点对应画面实际显示时刻，而不是主线程回调恰好执行的时刻。
          const displayOffset = clamp(
            (metadata.expectedDisplayTime - now) / 1000,
            -0.1,
            0.1,
          );
          this.publishVideoClock(metadata.mediaTime, displayOffset, now);
        }
        this.videoFrameCallbackId = this.video.requestVideoFrameCallback(tick);
      };
      this.videoFrameCallbackId = video.requestVideoFrameCallback(tick);
      return;
    }
    // 老浏览器没有 requestVideoFrameCallback 时以较低精度轮询 currentTime。
    this.videoClockTimer = setInterval(() => {
      if (!this.video) return;
      const mediaTime = this.video.currentTime;
      if (Number.isFinite(mediaTime) && mediaTime !== this.lastObservedVideoTime) {
        this.lastObservedVideoTime = mediaTime;
        this.emit('frame', { pts: mediaTime * 1000, duration: 0 });
      }
      if (this.hybridAudio) this.publishVideoClock(mediaTime, 0, performance.now());
    }, 50);
  }

  private publishVideoClock(
    mediaTimeSeconds: number,
    contextTimeOffset = 0,
    observedAt = performance.now(),
    force = false,
  ): void {
    const video = this.video;
    if (!this.hybridAudio || !video || video.paused || video.seeking || video.readyState < 2) {
      return;
    }
    // 多画面时无需每个视频帧都跨线程更新时钟；100ms 足以跟踪播放速率和直播追赶。
    if (!force && observedAt - this.lastVideoClockPublishedAt < 100) return;
    this.lastVideoClockPublishedAt = observedAt;
    // fork 已将外部音频 PTS 减去 MP4 remuxer 的 DTS base，可直接与 mediaTime 对齐。
    this.audio.setVideoClock(mediaTimeSeconds * 1000, video.playbackRate, contextTimeOffset);
  }

  /**
   * 停止 video clock 轮询（requestVideoFrameCallback / setInterval）。
   * 与 stopHybridAudio() 的区别：不终止 audio decoder、不清 hybridAudio 状态。
   */
  private stopVideoClock(): void {
    if (this.videoFrameCallbackId !== null && this.video
      && typeof this.video.cancelVideoFrameCallback === 'function') {
      this.video.cancelVideoFrameCallback(this.videoFrameCallbackId);
    }
    this.videoFrameCallbackId = null;
    this.lastObservedVideoTime = -1;

    if (this.videoClockTimer !== null) {
      clearInterval(this.videoClockTimer);
      this.videoClockTimer = null;
    }
  }

  private stopHybridAudio(): void {
    this.audioGeneration++;
    this.hybridAudio = false;
    this.hybridAudioReady = false;
    this.externalAudioConfig = null;
    this.pendingAudio = [];
    this.externalAudioDecoder?.terminate();
    this.externalAudioDecoder = null;
    this.stopVideoClock();
    this.audio.reset();
  }

  private emitAudioError(message: string, detail?: unknown): void {
    const code = ErrorCode.WS_FLV_DECODE_ERROR;
    this.emit('error', {
      code,
      severity: classifyError(code),
      fatal: false,
      message,
      detail,
    });
  }
}

function isFlvLikeProtocol(protocol: string): boolean {
  return protocol === 'ws-flv' || protocol === 'http-flv' || protocol === 'https-flv';
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** 防止开发服务器或浏览器缓存退回未适配 G.711 的上游 mpegts.js。 */
function hasExternalAudioEvents(): boolean {
  const events = mpegts.Events as mpegts.Events & ExternalAudioEvents;
  return typeof events.EXTERNAL_AUDIO_CONFIG === 'string'
    && typeof events.EXTERNAL_AUDIO_DATA === 'string'
    && typeof events.EXTERNAL_AUDIO_RESET === 'string';
}

/**
 * 尽力将 mpegts.js 错误码映射为内部枚举。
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
