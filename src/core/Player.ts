/**
 * Player:jessibuca 风格的实例化单路播放器。
 *
 * 用法:
 * ```ts
 * const player = new Player({ container: '#app', isLive: true, useMSE: true });
 * player.play('wss://.../cam01.flv');
 * player.on('play', () => ...);
 * player.on('error', (err, code) => ...);
 * player.screenshot('cam01');     // 截图下载
 * player.startRecord('cam01');    // 开始录像
 * player.stopRecord();            // 停止录像(下载)
 * player.mute();                  // 静音
 * player.setVolume(0.5);          // 调音量
 * player.setRotate(90);           // 旋转
 * player.setScale(1.5);           // 缩放
 * player.fullscreen();            // 进入全屏
 * player.quitFullscreen();        // 退出全屏
 * player.setWatermark({ ... });   // 水印
 * player.destroy();
 * ```
 *
 * 内部:
 * - 维护一个 MonitorSlot 实例（MSE 路径自管理传输，WebCodecs/WASM 路径由 Player 持有 video/canvas）。
 * - PlayerInternals 跟踪状态/心跳/录像,跨多个状态。
 * - UI 子模块(Container/ControlBar/Overlays/Screenshot/Recorder/Watermark)按需创建。
 *
 * 共享资源:
 * - 多个 Player 实例共享 TransportWorkerHub.instance() / DecoderWorkerHub.instance()。
 * - MAX_SLOTS=64 (Transport) / 36 (Decoder):超过即报错,与监控墙保持一致。
 */

import { MonitorSlot } from './MonitorSlot';
import type { SourceOptions } from '@shared/protocol';
import {
  resolveContainer,
  resolveDecoderBackend,
  type PlayerOptions,
  type ResolvedPlayerCoreOptions,
} from './PlayerOptions';
import type {
  PlayerEventsMap,
  PlayerEventName,
  PlayerEventListener,
  PlayerErrorPayload,
  PlayerScreenshotResult,
  PlayerRecordHandle,
  PlayerRecordResult,
} from './PlayerEvents';
import {
  createPlayerInternals,
  startHeartbeat,
  recordFinalize,
  recordReset,
  type PlayerInternalsState,
} from './PlayerInternals';
import { PlayerContainer } from '@ui/PlayerContainer';
import { PlayerControlBar, type ControlCommand } from '@ui/PlayerControlBar';
import { PlayerOverlays, type OverlayLevel } from '@ui/PlayerOverlays';
import { PlayerScreenshot } from '@ui/PlayerScreenshot';
import { PlayerRecorder } from '@ui/PlayerRecorder';
import { PlayerWatermark } from '@ui/PlayerWatermark';
import { TransportWorkerHub } from './TransportWorkerHub';
import { slotIdJitterMs } from '@shared/jitter';
import { ErrorCode } from '@shared/error-code';
import type { SlotStats, SlotStatus } from '@shared/stats';
import type { PipelineError } from '@shared/error-code';
import type { PlayerLanguage } from '@ui/i18n/player';
import { detectLanguage } from '@ui/i18n/player';
import type { PlayerWatermarkOptions } from './PlayerOptions';

type AnyListener = (data?: unknown) => void;

let playerInstanceCounter = 0;

export class Player {
  readonly slotId: string;
  readonly container: PlayerContainer;
  readonly overlays: PlayerOverlays;
  readonly controlBar: PlayerControlBar | null;
  slot: MonitorSlot;
  private readonly listeners = new Map<PlayerEventName, Set<AnyListener>>();
  private readonly state: PlayerInternalsState;
  private readonly options: ResolvedPlayerCoreOptions;
  private readonly watermark: PlayerWatermark;

  private keyboardHandler: ((e: KeyboardEvent) => void) | null = null;
  private fullscreenUnsub: (() => void) | null = null;
  private stopHeartbeat: (() => void) | null = null;

  private destroyed = false;

  constructor(opts: PlayerOptions) {
    if (!opts || !opts.container) {
      throw new Error('Player: container is required');
    }
    const zIndex = opts.zIndex ?? 100;
    const root = resolveContainer(opts.container, zIndex);
    const language: PlayerLanguage = detectLanguage();
    const container = new PlayerContainer({
      root,
      controls: opts.controls !== false,
      showLogo: Boolean(opts.showLogo),
      logoUrl: opts.logoUrl,
      language,
      zIndex,
    });
    const decoderBackend = resolveDecoderBackend(opts);
    const containerHost = root;

    const showRotate = opts.rotate !== undefined && opts.rotate !== 0;
    const showScale = opts.scale !== undefined && opts.scale !== 1;
    const showWatermark = Boolean(opts.watermark);
    const showDestroy = false;

    const slotId = `hq-player-${(++playerInstanceCounter).toString(36)}-${slotIdJitterMs(containerHost.id || containerHost.dataset['hqPlayerRoot'] || 'root', 0xfff).toString(36)}`;
    const volume = opts.volume ?? 1;
    const muted = opts.muted !== false;
    const startInternals = createPlayerInternals(slotId, {
      heartbeat: opts.heartbeat ?? 2000,
      timeout: opts.timeout ?? 5000,
      muted,
      volume,
      rotate: opts.rotate ?? 0,
      scale: opts.scale ?? 1,
    });

    this.slotId = slotId;
    this.container = container;
    this.state = startInternals;
    this.watermark = new PlayerWatermark(this.container.watermarkContainer);

    // 控制条：always/auto 取决于 controls 配置
    this.controlBar = opts.controls !== false
      ? new PlayerControlBar({
        container: this.container.controlBarContainer,
        language,
        showRotate,
        showScale,
        showWatermark,
        showDestroy,
        autoHide: opts.autoHideControls !== false,
        autoHideMs: opts.controlAutoHideDelayMs ?? 2500,
        onCommand: (cmd, value) => this.handleControlCommand(cmd, value),
        initial: { muted, volume, state: 'idle' },
      })
      : null;
    this.container.setControls(
      opts.controls !== false,
      opts.controls === false ? 'hidden' : (opts.autoHideControls === false ? 'always' : 'auto'),
    );
    this.container.setRotate(opts.rotate ?? 0);
    this.container.setScale(opts.scale ?? 1);

    // 浮层
    this.overlays = new PlayerOverlays({
      container: this.container.overlayContainer,
      language,
      loadingText: opts.loadingText,
      onReconnect: () => this.handleReconnect(),
    });

    // 解析目标元素类型
    const useVideoRender = decoderBackend.startsWith('webcodecs') && Boolean(opts.wcsUseVideoRender);
    let videoEl: HTMLVideoElement | null = null;
    let canvasEl: HTMLCanvasElement | null = null;
    if (useVideoRender) {
      videoEl = document.createElement('video');
      videoEl.muted = muted;
      videoEl.playsInline = true;
      videoEl.autoplay = false;
      videoEl.disablePictureInPicture = true;
      this.container.setVideoElement(videoEl);
    } else if (decoderBackend === 'mse' || decoderBackend === 'webrtc' || (decoderBackend === 'auto' && (opts.useMSE !== false))) {
      videoEl = document.createElement('video');
      videoEl.muted = muted;
      videoEl.playsInline = true;
      videoEl.autoplay = false;
      videoEl.disablePictureInPicture = true;
      this.container.setVideoElement(videoEl);
    } else {
      canvasEl = document.createElement('canvas');
      canvasEl.width = 1;
      canvasEl.height = 1;
      this.container.setCanvasElement(canvasEl);
    }

    const resolvedCoreOptions: ResolvedPlayerCoreOptions = {
      container: root,
      width: opts.width ?? root.clientWidth ?? 640,
      height: opts.height ?? root.clientHeight ?? 360,
      fitMode: opts.fitMode ?? 'contain',
      decoderBackend,
      decoderMode: opts.decoderMode ?? 'auto',
      useVideoRender,
      isLive: opts.isLive ?? true,
      videoBuffer: opts.videoBuffer ?? 0.2,
      heartbeat: opts.heartbeat ?? 2000,
      timeout: opts.timeout ?? 5000,
      showBandwidth: opts.showBandwidth ?? false,
      rotate: opts.rotate ?? 0,
      scale: opts.scale ?? 1,
      controls: opts.controls !== false,
      autoHideControls: opts.autoHideControls !== false,
      controlAutoHideDelayMs: opts.controlAutoHideDelayMs ?? 2500,
      showLogo: opts.showLogo ?? false,
      logoUrl: opts.logoUrl ?? '',
      loadingText: opts.loadingText ?? (language === 'zh-CN' ? '加载中' : 'Loading…'),
      muted,
      volume,
      audioMode: opts.audioMode ?? 'auto',
      keyboard: opts.keyboard !== false,
      debug: Boolean(opts.debug),
      zIndex,
      decoder: opts.decoder,
      errorFormatter: opts.errorFormatter,
      source: typeof opts.source === 'string' ? { protocol: 'ws-flv', url: opts.source } : opts.source,
    };
    this.options = resolvedCoreOptions;

    const transportHub = TransportWorkerHub.instance();
    let source: SourceOptions;
    if (resolvedCoreOptions.source) {
      source = resolvedCoreOptions.source;
    } else {
      // Placeholder 占位，play(url) 会覆盖。
      source = { protocol: 'ws-flv', url: '' };
    }
    this.state.source = source;

    const slotOpts = {
      slotId,
      source,
      video: videoEl ?? undefined,
      canvas: canvasEl ?? undefined,
      size: { w: resolvedCoreOptions.width, h: resolvedCoreOptions.height },
      decoderBackend: decoderBackend === 'auto' ? undefined : decoderBackend,
      decoderMode: resolvedCoreOptions.decoderMode,
      useVideoRender,
      fitMode: resolvedCoreOptions.fitMode,
      autoStart: false, // 由 Player.play() 显式控制
      decoderAssets: opts.decoder,
      transportHub,
      videoBuffer: resolvedCoreOptions.videoBuffer,
      isLive: resolvedCoreOptions.isLive,
      muted,
      volume,
      audioMode: resolvedCoreOptions.audioMode,
    };
    this.slot = new MonitorSlot(slotOpts);

    this.mountListeners();
    this.installKeyboard();
    this.installFullscreenListener();

    // 启动心跳(由 PlayerInternals 把超时事件抛给 this)
    this.stopHeartbeat = startHeartbeat(this.state, {
      onTick: (stats) => this.emit('stats', this.toPlayerStats(stats)),
      onTimeout: (code, message) => this.handleTimeout(code, message),
      onStatsChange: (status) => this.handleStatus(status as SlotStatus),
    });

    // 可选启动水印
    if (opts.watermark) this.setWatermark(opts.watermark);

    if (opts.autoplay) {
      // 异步启动,避免阻塞构造
      queueMicrotask(() => {
        if (!this.destroyed && !this.playStarted) {
          // 若 source 已是 SourceOptions 对象,直接传给 play(),避免 URL 字符串被 detectSource()
          // 按前缀误判(例如 ZLM 的 http://.../index/api/webrtc 被错判成 http-flv)。
          try {
            this.play(
              typeof opts.source === 'string'
                ? opts.source
                : (opts.source ?? { protocol: 'ws-flv', url: '' })
            );
          } catch { /* 忽略 */ }
        }
      });
    }
  }

  private playStarted = false;

  // ----------------------------------------------------------------------
  // 公开 API
  // ----------------------------------------------------------------------

  /**
   * 启动播放。url 可以是字符串或 SourceOptions。
   * - 字符串:按 url 协议特征自动推断 ws-flv / http-flv / webrtc;
   * - SourceOptions:完整形态,允许 signaling / fallback 等。
   */
  play(url: string | SourceOptions): void {
    if (this.destroyed) throw new Error('Player: destroyed');
    let source: SourceOptions;
    if (typeof url === 'string') {
      source = detectSource(url);
    } else {
      source = url;
    }
    if (!source.protocol) source.protocol = 'ws-flv';
    if (!source.autoReconnect) source.autoReconnect = true;
    if (source.maxReconnectAttempts === undefined) source.maxReconnectAttempts = 5;
    if (source.reconnectDelayMs === undefined) source.reconnectDelayMs = 2000;
    if (source.receiveAudio === undefined) source.receiveAudio = false;
    this.state.source = source;
    this.playStarted = true;
    this.overlays.show('loading');
    this.controlBar?.setState('connecting');
    try {
      if (this.slot.getSource().protocol !== source.protocol) {
        this.rebuildSlotForProtocol(source);
      } else {
        this.slot.replaceSource(source);
      }
      this.slot.start();
    } catch (err) {
      // 当前 source 与后端不兼容时（例如把 ws-flv URL 传给 wasm 槽位），
      // 内部 Record 仍可能被 MonitorSlot 接受，这里直接暴露错误。
      const code = ErrorCode.PROTOCOL_UNSUPPORTED;
      this.emitError(code, err instanceof Error ? err.message : String(err));
    }
    this.emit('play', undefined);
  }

  pause(): void {
    if (this.destroyed) return;
    this.slot.pause();
    this.controlBar?.setState('paused');
    this.emit('pause', undefined);
  }

  resume(): void {
    if (this.destroyed) return;
    this.slot.resume();
  }

  /** 销毁 Player 并释放所有资源。调用后对象不可再用。 */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.uninstallKeyboard();
    if (this.fullscreenUnsub) this.fullscreenUnsub();
    if (this.stopHeartbeat) this.stopHeartbeat();
    this.controlBar?.dispose();
    this.overlays.dispose();
    this.watermark.dispose();
    try {
      this.slot.destroy();
    } catch (err) {
      if (this.options.debug) console.error('[Player] slot.destroy threw', err);
    }
    this.container.dispose();
    this.emit('destroy', undefined);
    this.listeners.clear();
  }

  isDestroyed(): boolean { return this.destroyed; }

  // ---- 视频控制 ----

  /** 进入全屏。 */
  async fullscreen(): Promise<void> {
    await this.container.requestFullscreen();
  }

  /** 退出全屏。 */
  async quitFullscreen(): Promise<void> {
    await this.container.quitFullscreen();
  }

  isFullscreen(): boolean {
    return this.container.isFullscreen();
  }

  // ---- 截图 ----

  async screenshot(name?: string): Promise<PlayerScreenshotResult | null> {
    const target = this.container.getVideoElement() ?? this.container.getCanvasElement();
    if (!target) return null;
    const result = await PlayerScreenshot.capture(target);
    if (result) {
      const filename = PlayerScreenshot.suggestFilename(name, 'png');
      PlayerScreenshot.download(result, filename);
      this.emit('screenshot', result);
    }
    return result;
  }

  // ---- 录像 ----

  /**
   * 开始录像。返回内部状态句柄(也可通过 player.on('recordStart') 监听)。
   * - name:仅影响建议文件名。
   * - 失败时(MediaRecorder 不支持 / captureStream 受限)返回 null。
   */
  startRecord(name?: string): PlayerRecordHandle | null {
    if (this.state.record.active) return this.handleRecordHandle();
    const target = this.container.getVideoElement() ?? this.container.getCanvasElement();
    if (!target) return null;
    try {
      PlayerRecorder.start(
        target,
        this.state.record,
        () => { /* 录像进度回调，字节数在内部累计 */ },
      );
    } catch (err) {
      // 即使降级到默认 mime,MediaRecorder 仍可能抛错;回退 try。
      try {
        PlayerRecorder.start(target, this.state.record, () => {});
      } catch (err2) {
        this.emitError(ErrorCode.PROTOCOL_UNSUPPORTED, `record start failed: ${(err2 as Error)?.message ?? err}`);
        recordReset(this.state);
        return null;
      }
    }
    this.state.record.active = true;
    this.state.record.suggestedFilename = PlayerRecorder.suggestFilename(name, 'webm');
    this.controlBar?.setRecording(true);
    const handle = this.handleRecordHandle();
    this.emit('recordStart', handle);
    return handle;
  }

  stopRecord(): Promise<PlayerRecordResult | null> {
    return new Promise((resolve) => {
      if (!this.state.record.active) {
        resolve(null);
        return;
      }
      // recorder.stop 是异步,但 chunks 在 dataavailable 事件中已累积;这里直接同步打包。
      PlayerRecorder.stop(this.state.record);
      const filename = this.state.record.suggestedFilename;
      const bytesRecorded = this.state.record.bytesRecorded;
      const finalized = recordFinalize(this.state);
      if (!finalized) { resolve(null); return; }
      recordReset(this.state);
      this.controlBar?.setRecording(false);
      const result: PlayerRecordResult = {
        blob: finalized.blob,
        url: finalized.url,
        durationMs: finalized.durationMs,
        active: false,
        suggestedFilename: filename,
        bytesRecorded,
      };
      PlayerRecorder.download({ blob: result.blob, url: result.url }, filename);
      this.emit('recordStop', result);
      resolve(result);
    });
  }

  // ---- 音量 ----

  setVolume(volume: number): void {
    const v = Math.max(0, Math.min(1, volume));
    this.state.volume = v;
    this.slot.setVolume(v);
    this.controlBar?.setVolume(v);
    this.emitVolume();
  }

  getVolume(): number { return this.state.volume; }
  isMuted(): boolean { return this.state.muted; }

  mute(): void {
    this.state.muted = true;
    this.slot.setMuted(true);
    this.controlBar?.setMuted(true);
    this.emitVolume();
  }

  unmute(): void {
    this.state.muted = false;
    this.slot.setMuted(false);
    this.controlBar?.setMuted(false);
    this.emitVolume();
  }

  toggleMute(): void {
    if (this.state.muted) this.unmute(); else this.mute();
  }

  // ---- 旋转 / 缩放 ----

  setRotate(deg: number): void {
    const d = ((deg % 360) + 360) % 360;
    this.state.rotate = d;
    this.container.setRotate(d);
    this.emit('rotate', { rotate: d });
  }

  getRotate(): number { return this.state.rotate; }

  setScale(scale: number): void {
    const s = Math.max(0.1, Math.min(4, scale));
    this.state.scale = s;
    this.container.setScale(s);
    this.emit('scale', { scale: s });
  }

  getScale(): number { return this.state.scale; }

  // ---- 水印 ----

  setWatermark(options: PlayerWatermarkOptions | null): void {
    this.watermark.set(options);
    this.emit('watermark', { watermark: this.watermark.get() });
  }

  clearWatermark(): void {
    this.watermark.clear();
    this.emit('watermark', { watermark: null });
  }

  // ---- 事件订阅 ----

  on<E extends PlayerEventName>(event: E, listener: PlayerEventListener<E>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as AnyListener);
    return () => this.listeners.get(event)?.delete(listener as AnyListener);
  }

  off<E extends PlayerEventName>(event: E, listener: PlayerEventListener<E>): void {
    this.listeners.get(event)?.delete(listener as AnyListener);
  }

  // ---- 状态查询 ----

  getStatus(): SlotStatus { return this.state.lastStats.status; }
  getStats(): SlotStats { return { ...this.state.lastStats }; }
  getSource(): SourceOptions | null { return this.state.source ? { ...this.state.source } : null; }
  getBackend(): NonNullable<PlayerOptions['decoderBackend']> { return this.options.decoderBackend; }

  // ----------------------------------------------------------------------
  // 内部
  // ----------------------------------------------------------------------

  private mountListeners(): void {
    // slot.on('status') 把生命周期作为 state 事件对外分发,与 jessibuca 'state' 一致。
    this.slot.on('status', (status: SlotStatus) => {
      this.handleStatus(status);
    });
    // slot.on('stats') 镜像 stats(加入 currentSource)
    this.slot.on('stats', (stats) => {
      this.state.lastStats = { ...stats };
      if (this.options.showBandwidth) {
        this.container.setBandwidth(formatBandwidth(stats));
      }
      this.emit('stats', this.toPlayerStats(stats));
    });
    // 将 slot.on('error') 转发为 emit('error')。
    this.slot.on('error', (err) => {
      // err.message 形如 `[CODE] rest`;解析回 code
      const m = /^\[([A-Z_0-9]+)\]\s*(.*)$/.exec(err.message);
      const code = (m?.[1] ?? ErrorCode.WS_FLV_DECODE_ERROR) as ErrorCode;
      const msg = m?.[2] ?? err.message;
      this.state.lastError = { code, message: msg };
      this.emitError(code, msg, err);
    });
    // pipeline 帧 / 配置事件
    this.slot.getPipeline().on('configured', () => {
      const meta = this.slot.getStats();
      this.state.lastStats = { ...meta };
      this.emit('stats', this.toPlayerStats(meta));
    });
  }

  private toPlayerStats(stats: SlotStats): import('./PlayerEvents').PlayerStatsPayload {
    return {
      ...stats,
      currentSource: this.state.source ? { ...this.state.source } : null,
    };
  }

  private handleStatus(status: SlotStatus): void {
    this.state.lastStats.status = status;
    this.controlBar?.setState(status);
    let level: OverlayLevel = 'none';
    if (status === 'connecting' || status === 'buffering') level = 'buffering';
    else if (status === 'reconnecting') level = 'buffering';
    else if (status === 'error') level = 'error';
    else if (status === 'no-signal') level = 'no-signal';
    else if (status === 'idle') level = 'loading';
    if (level === 'error' && this.state.lastError) {
      const message = this.formatErrorMessage(this.state.lastError.code, this.state.lastError.message);
      this.overlays.show('error', {
        code: this.state.lastError.code,
        message,
        reconnectable: true,
      });
    } else {
      this.overlays.show(level);
    }
    this.emit('state', status);
    this.emit('status', status);
  }

  private handleControlCommand(cmd: ControlCommand, value?: unknown): void {
    switch (cmd) {
      case 'play':
        if (this.state.lastStats.status === 'paused') this.resume();
        else if (this.state.source) {
          // 已经在播放时按下 play 按钮即可切换为暂停
          if (this.state.lastStats.status === 'playing') this.pause();
          else this.play(this.state.source);
        }
        break;
      case 'mute-toggle':
        this.toggleMute();
        break;
      case 'volume':
        if (typeof value === 'number') this.setVolume(value);
        break;
      case 'screenshot':
        void this.screenshot();
        break;
      case 'record-toggle':
        if (this.state.record.active) void this.stopRecord();
        else this.startRecord();
        break;
      case 'fullscreen-toggle':
        if (this.container.isFullscreen()) {
          void this.container.quitFullscreen();
        } else {
          void this.container.requestFullscreen();
        }
        break;
      case 'rotate':
        this.setRotate((this.state.rotate + 90) % 360);
        break;
      case 'scale':
        this.setScale(this.state.scale === 1 ? 1.5 : 1);
        break;
      case 'watermark':
        // 简化:循环一个 demo 水印(text = 时间戳),用作 onCommand 触发样例。
        this.setWatermark({ text: new Date().toLocaleString(), fontSize: 14, alpha: 0.7 });
        break;
      case 'clear-watermark':
        this.clearWatermark();
        break;
      case 'destroy':
        this.destroy();
        break;
      default:
        // 无操作
        break;
    }
  }

  private handleRecordHandle(): PlayerRecordHandle {
    return {
      active: this.state.record.active,
      suggestedFilename: this.state.record.suggestedFilename,
      bytesRecorded: this.state.record.bytesRecorded,
    };
  }

  private handleReconnect(): void {
    if (this.state.source) this.play(this.state.source);
  }

  private handleTimeout(code: ErrorCode, message: string): void {
    this.state.lastError = { code, message };
    this.emitError(code, message);
    this.emit('timeout', { code, message });
    this.overlays.show('no-signal');
  }

  private emitError(code: ErrorCode, message: string, cause?: PipelineError | Error): void {
    const payload: PlayerErrorPayload = { code, message, cause };
    // 同时 emit error 事件 + 可能影响 status 浮层已在 handleStatus 中处理。
    this.emit('error', payload);
  }

  /**
   * 不同协议可能要求不同的渲染目标（例如 WebRTC 必须使用 video，裸 H.264 自动路径使用 canvas）。
   * 因此跨协议换源时重建槽位和管线；同协议换 URL 则由 MonitorSlot 原地重启。
   */
  private rebuildSlotForProtocol(source: SourceOptions): void {
    this.slot.destroy();

    const useVideo = this.requiresVideoTarget(source);
    let video = this.container.getVideoElement();
    let canvas = this.container.getCanvasElement();
    if (useVideo && !video) {
      canvas = null;
      this.container.setCanvasElement(null);
      video = document.createElement('video');
      video.muted = this.state.muted;
      video.volume = this.state.volume;
      video.playsInline = true;
      video.autoplay = false;
      video.disablePictureInPicture = true;
      this.container.setVideoElement(video);
    } else if (!useVideo && !canvas) {
      video = null;
      this.container.setVideoElement(null);
      canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      this.container.setCanvasElement(canvas);
    }

    this.slot = new MonitorSlot({
      slotId: this.slotId,
      source,
      video: video ?? undefined,
      canvas: canvas ?? undefined,
      size: { w: this.options.width, h: this.options.height },
      decoderBackend: this.options.decoderBackend === 'auto' ? undefined : this.options.decoderBackend,
      decoderMode: this.options.decoderMode,
      useVideoRender: this.options.useVideoRender,
      fitMode: this.options.fitMode,
      autoStart: false,
      decoderAssets: this.options.decoder,
      transportHub: TransportWorkerHub.instance(),
      videoBuffer: this.options.videoBuffer,
      isLive: this.options.isLive,
      muted: this.state.muted,
      volume: this.state.volume,
      audioMode: this.options.audioMode ?? 'auto',
    });
    this.mountListeners();
  }

  private requiresVideoTarget(source: SourceOptions): boolean {
    if (source.protocol === 'webrtc') return true;
    if (this.options.decoderBackend === 'mse' || this.options.decoderBackend === 'webrtc') return true;
    if (this.options.decoderBackend === 'webcodecs-hw' || this.options.decoderBackend === 'webcodecs-sw') {
      return this.options.useVideoRender;
    }
    if (this.options.decoderBackend === 'auto') {
      return source.protocol === 'ws-flv' || source.protocol === 'http-flv';
    }
    return false;
  }

  private formatErrorMessage(code: ErrorCode, message: string): string {
    try {
      return this.options.errorFormatter?.({ code, message }) ?? message;
    } catch (err) {
      if (this.options.debug) console.error('[Player] errorFormatter threw', err);
      return message;
    }
  }

  private emitVolume(): void {
    this.emit('volume', { volume: this.state.volume, muted: this.state.muted });
  }

  private installKeyboard(): void {
    if (this.options.keyboard === false) return;
    const handler = (e: KeyboardEvent) => {
      // 仅在容器获得焦点或鼠标悬停时响应（避免抢占全局快捷键）。
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (e.code === 'Space') {
        e.preventDefault();
        this.togglePlayPause();
      } else if (e.code === 'KeyM') {
        e.preventDefault();
        this.toggleMute();
      } else if (e.code === 'KeyF') {
        e.preventDefault();
        this.toggleFullscreen();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        this.setVolume(Math.max(0, this.state.volume - 0.05));
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        this.setVolume(Math.min(1, this.state.volume + 0.05));
      } else if (e.code === 'Escape' && this.container.isFullscreen()) {
        e.preventDefault();
        void this.container.quitFullscreen();
      }
    };
    this.keyboardHandler = handler;
    window.addEventListener('keydown', handler);
  }

  private uninstallKeyboard(): void {
    if (this.keyboardHandler) {
      window.removeEventListener('keydown', this.keyboardHandler);
      this.keyboardHandler = null;
    }
  }

  private installFullscreenListener(): void {
    this.fullscreenUnsub = this.container.onFullscreenChange(() => {
      const flag = this.container.isFullscreen();
      this.state.fullscreen = flag;
      this.container.setFullscreen(flag);
      this.controlBar?.setFullscreen(flag);
      this.emit('fullscreen', { fullscreen: flag });
    });
  }

  private togglePlayPause(): void {
    if (this.state.lastStats.status === 'playing') this.pause();
    else if (this.state.source) this.play(this.state.source);
  }

  private toggleFullscreen(): void {
    if (this.container.isFullscreen()) void this.container.quitFullscreen();
    else void this.container.requestFullscreen();
  }

  private emit<E extends PlayerEventName>(event: E, payload: PlayerEventsMap[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const l of set) {
      try {
        (l as PlayerEventListener<E>)(payload);
      } catch (err) {
        if (this.options.debug) console.error(`[Player] listener for ${String(event)} threw`, err);
      }
    }
  }
}

// ----------------------------------------------------------------------
// 工具函数
// ----------------------------------------------------------------------

function formatBandwidth(stats: SlotStats): string | null {
  const parts: string[] = [];
  const fps = stats.decoder?.fps;
  if (typeof fps === 'number' && Number.isFinite(fps)) {
    parts.push(`FPS ${fps.toFixed(1)}`);
  }
  const bitrate = stats.transport?.bitrateBps;
  if (typeof bitrate === 'number' && Number.isFinite(bitrate) && bitrate > 0) {
    const unit = bitrate >= 1_000_000 ? 'Mbps' : 'Kbps';
    const value = bitrate >= 1_000_000 ? bitrate / 1_000_000 : bitrate / 1_000;
    parts.push(`${value.toFixed(1)} ${unit}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function detectSource(url: string): SourceOptions {
  const lower = url.toLowerCase();
  if (lower.startsWith('ws://') || lower.startsWith('wss://')) {
    return { protocol: 'ws-flv', url };
  }
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    // SourceProtocol 暂不区分 http/https + flv;统一用 'http-flv'。
    return { protocol: 'http-flv', url };
  }
  // webrtc:// 也支持
  if (lower.startsWith('webrtc://')) return { protocol: 'webrtc', url };
  return { protocol: 'ws-flv', url };
}
