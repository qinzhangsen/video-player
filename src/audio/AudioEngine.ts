import type { AudioConfig } from '../shared/media';
import type { AudioMode, AudioPath, PcmAudioFrame } from './types';
import pcmAudioProcessorUrl from './pcm-audio-processor.ts?worker&url';

const MAX_FALLBACK_BUFFERED_SECONDS = 1;
const JESSIBUCA_BLOCK_SIZE = 1024;
const JESSIBUCA_MAX_BLOCKS = 50;

export interface AudioEngineOptions {
  muted?: boolean;
  volume?: number;
  onError?: (error: Error) => void;
  mode?: AudioMode;
}

/**
 * 播放器级统一音频出口。
 *
 * - native：MSE / WebRTC 的 HTMLMediaElement 音轨，浏览器负责解码和同步；
 * - wasm：普通 PCM 通过 AudioWorklet 播放，G.711 使用 Jessibuca 的固定块队列；
 * - disabled：完全不输出声音。
 */
export class AudioEngine {
  private path: AudioPath = 'disabled';
  private readonly mode: AudioMode;
  private nativeMedia: HTMLMediaElement | null = null;
  private context: AudioContext | null = null;
  private gain: GainNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private workletModuleLoaded = false;
  private scriptProcessor: ScriptProcessorNode | null = null;
  private jessibucaQueue: Float32Array[][] = [];
  private jessibucaPending: Float32Array[] = [];
  private jessibucaPendingOffset = 0;
  private jessibucaChannels = 0;
  private useJessibucaSink = false;
  private useScheduledFallback = false;
  private scheduledUntil = 0;
  private scheduledSources = new Set<AudioBufferSourceNode>();
  private muted: boolean;
  private volume: number;
  private videoPts: number | null = null;
  private videoPlaybackRate = 1;
  private videoClockContextOffset = 0;
  private mediaClockSuspended = false;
  private configuredSampleRate = 0;
  private disposed = false;
  private readonly onError?: (error: Error) => void;

  constructor(options: AudioEngineOptions = {}) {
    this.muted = options.muted ?? true;
    this.volume = clampVolume(options.volume ?? 1);
    this.mode = options.mode ?? 'auto';
    this.onError = options.onError;
  }

  get currentPath(): AudioPath { return this.path; }

  get outputSampleRate(): number { return this.context?.sampleRate ?? 0; }

  setPath(path: AudioPath): void {
    if (this.disposed || this.path === path) return;
    this.path = path;
    if (path !== 'wasm') this.clear();
    this.applyOutputState();
  }

  setDefaultPath(path: AudioPath): void {
    this.setPath(this.mode === 'auto' ? path : this.mode);
  }

  attachNativeMedia(media: HTMLMediaElement): void {
    if (this.disposed) return;
    this.nativeMedia = media;
    this.applyNativeState();
  }

  detachNativeMedia(media?: HTMLMediaElement): void {
    if (!media || this.nativeMedia === media) this.nativeMedia = null;
  }

  /** 配置 WASM 音频输出，并返回应传给 WASM 的目标采样率。 */
  async configure(config: AudioConfig): Promise<number> {
    if (this.disposed) return 0;
    if (this.mode === 'native' || this.mode === 'disabled') return 0;
    const useJessibucaSink = config.codec === 'pcma' || config.codec === 'pcmu';
    this.setPath('wasm');
    const context = this.ensureContext();
    if (!context) return 0;
    this.configuredSampleRate = context.sampleRate;
    if (useJessibucaSink) {
      this.activateJessibucaSink(context, config.numberOfChannels);
      return this.configuredSampleRate;
    }
    this.deactivateJessibucaSink();
    await this.ensurePcmSink(context);
    return this.configuredSampleRate;
  }

  /**
   * 输入一帧平面 Float32 PCM。Worklet 根据 PCM PTS 和视频时钟决定何时播放，
   * 主线程不能用 scheduledUntil 猜测它的实际消费量，否则补静音或跳样后会误清队列。
   */
  enqueue(frame: PcmAudioFrame): void {
    if (this.disposed || this.path !== 'wasm' || this.mediaClockSuspended || !frame.planes.length) return;
    const context = this.context;
    if (!context || frame.sampleRate <= 0 || frame.channels <= 0) return;
    const first = frame.planes[0];
    if (!first) return;
    const samples = first.byteLength / Float32Array.BYTES_PER_ELEMENT;
    if (!Number.isFinite(samples) || samples <= 0) return;

    const planes = frame.planes.map((plane) => new Float32Array(plane));
    if (this.useJessibucaSink) {
      this.enqueueJessibucaPcm(planes);
      return;
    }
    if (this.worklet) {
      const transfer = planes.map((plane) => plane.buffer as Transferable);
      this.worklet.port.postMessage({
        type: 'pcm',
        pts: frame.pts,
        sampleRate: frame.sampleRate,
        planes,
      }, transfer);
      return;
    }
    if (this.useScheduledFallback
      && this.bufferedSeconds(context) < MAX_FALLBACK_BUFFERED_SECONDS) {
      this.scheduleFallback(context, planes, frame.channels, frame.sampleRate);
    }
  }

  setVideoClock(pts: number, playbackRate = 1, contextTimeOffset = 0): void {
    if (!Number.isFinite(pts)) return;
    this.videoPts = pts;
    this.videoPlaybackRate = normalizePlaybackRate(playbackRate);
    this.videoClockContextOffset = Number.isFinite(contextTimeOffset) ? contextTimeOffset : 0;
    this.mediaClockSuspended = false;
    this.postMediaClock(pts, this.videoPlaybackRate, this.videoClockContextOffset);
  }

  /**
   * 视频暂停、等待数据或跳转时停止 PCM 消费并清空短队列。恢复后的第一帧视频
   * 会通过 setVideoClock() 建立新的 AudioContext/媒体时钟锚点。
   */
  suspendMediaClock(): void {
    if (this.disposed) return;
    this.videoPts = null;
    this.videoClockContextOffset = 0;
    this.mediaClockSuspended = true;
    this.clear();
    this.worklet?.port.postMessage({ type: 'clock', running: false });
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyOutputState();
    if (!muted) void this.resume();
  }

  setVolume(volume: number): void {
    this.volume = clampVolume(volume);
    this.applyOutputState();
  }

  async resume(): Promise<void> {
    const context = this.context;
    if (!context || context.state === 'running') return;
    try {
      await context.resume();
    } catch (error) {
      this.report(error);
    }
  }

  reset(): void {
    this.videoPts = null;
    this.videoPlaybackRate = 1;
    this.videoClockContextOffset = 0;
    this.mediaClockSuspended = false;
    this.clear();
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    this.deactivateJessibucaSink();
    this.worklet?.disconnect();
    this.worklet = null;
    this.gain?.disconnect();
    this.gain = null;
    const context = this.context;
    this.context = null;
    if (context && context.state !== 'closed') void context.close().catch(() => undefined);
    this.nativeMedia = null;
  }

  private ensureContext(): AudioContext | null {
    if (this.context) return this.context;
    if (typeof AudioContext === 'undefined') {
      this.report(new Error('Web Audio API is not available in this browser'));
      return null;
    }
    try {
      const context = new AudioContext();
      const gain = context.createGain();
      gain.connect(context.destination);
      this.context = context;
      this.gain = gain;
      this.applyGainState();
      return context;
    } catch (error) {
      this.report(error);
      return null;
    }
  }

  private async ensurePcmSink(context: AudioContext): Promise<void> {
    if (this.useJessibucaSink || this.worklet || this.useScheduledFallback) return;
    if (context.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        // `?worker&url` 让 Vite 先移除 TypeScript 类型并输出可执行 JS，再把 URL 交给 AudioWorklet。
        if (!this.workletModuleLoaded) {
          await context.audioWorklet.addModule(pcmAudioProcessorUrl);
          this.workletModuleLoaded = true;
        }
        // configure() 可能在 addModule() 期间切换到了 G.711，不能让迟到的 Worklet
        // 与 Jessibuca ScriptProcessor 同时连接到输出。
        if (this.disposed || this.useJessibucaSink || this.context !== context) return;
        const node = new AudioWorkletNode(context, 'hq-pcm-audio', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        node.connect(this.gain!);
        this.worklet = node;
        if (this.videoPts !== null && !this.mediaClockSuspended) {
          this.postMediaClock(
            this.videoPts,
            this.videoPlaybackRate,
            this.videoClockContextOffset,
          );
        }
        return;
      } catch (error) {
        this.report(error);
      }
    }
    // 旧版浏览器的降级方案：逐帧 AudioBufferSource 调度。性能较低，但保证仍能出声。
    this.useScheduledFallback = true;
  }

  /**
   * 创建与 Jessibuca 一致的 G.711 PCM 出口：每次音频回调只消费一个 1024 采样块。
   * ScriptProcessor 已废弃，但 Chromium 仍支持；这里只对明确要求兼容 Jessibuca
   * 行为的 PCMA/PCMU 启用，其它编码继续使用 AudioWorklet。
   */
  private activateJessibucaSink(context: AudioContext, channels: number): void {
    const channelCount = Math.max(1, Math.min(channels || 1, 2));
    this.useJessibucaSink = true;
    this.worklet?.port.postMessage({ type: 'clear' });
    this.worklet?.disconnect();
    this.worklet = null;
    this.useScheduledFallback = false;
    this.clearScheduledSources();

    if (this.scriptProcessor && this.jessibucaChannels === channelCount) {
      this.clearJessibucaQueue();
      return;
    }
    this.deactivateScriptProcessor();

    const processor = context.createScriptProcessor(JESSIBUCA_BLOCK_SIZE, 0, channelCount);
    processor.onaudioprocess = (event) => {
      const output = event.outputBuffer;
      for (let channel = 0; channel < output.numberOfChannels; channel++) {
        output.getChannelData(channel).fill(0);
      }
      if (this.disposed || this.path !== 'wasm' || !this.useJessibucaSink
        || this.mediaClockSuspended) return;

      // 默认不做 PTS 级音视频同步。与 Jessibuca 一样，欠载时本次自然输出静音，
      // 下一块到达后立即恢复，避免反复蓄水造成周期性卡顿。
      const block = this.jessibucaQueue.shift();
      if (!block) return;
      for (let channel = 0; channel < output.numberOfChannels; channel++) {
        output.getChannelData(channel).set(block[channel] ?? block[0]!);
      }
    };
    processor.connect(this.gain!);
    this.scriptProcessor = processor;
    this.jessibucaChannels = channelCount;
    this.clearJessibucaQueue();
  }

  /** 把 FFmpeg-WASM 的任意长度 PCM 严格拼成 Jessibuca 使用的 1024 采样块。 */
  private enqueueJessibucaPcm(planes: Float32Array[]): void {
    const source = planes[0];
    if (!source?.length || this.jessibucaChannels <= 0) return;
    let sourceOffset = 0;
    while (sourceOffset < source.length) {
      if (this.jessibucaPending.length === 0) {
        this.jessibucaPending = Array.from(
          { length: this.jessibucaChannels },
          () => new Float32Array(JESSIBUCA_BLOCK_SIZE),
        );
      }
      const count = Math.min(
        JESSIBUCA_BLOCK_SIZE - this.jessibucaPendingOffset,
        source.length - sourceOffset,
      );
      for (let channel = 0; channel < this.jessibucaChannels; channel++) {
        const input = planes[channel] ?? source;
        this.jessibucaPending[channel]!.set(
          input.subarray(sourceOffset, sourceOffset + count),
          this.jessibucaPendingOffset,
        );
      }
      sourceOffset += count;
      this.jessibucaPendingOffset += count;
      if (this.jessibucaPendingOffset !== JESSIBUCA_BLOCK_SIZE) continue;

      this.jessibucaQueue.push(this.jessibucaPending);
      this.jessibucaPending = [];
      this.jessibucaPendingOffset = 0;
      // 原版 Jessibuca 在积压超过 50 块时丢最旧块，以直播低延迟优先。
      while (this.jessibucaQueue.length > JESSIBUCA_MAX_BLOCKS) this.jessibucaQueue.shift();
    }
  }

  private deactivateJessibucaSink(): void {
    this.useJessibucaSink = false;
    this.deactivateScriptProcessor();
    this.clearJessibucaQueue();
  }

  private deactivateScriptProcessor(): void {
    const processor = this.scriptProcessor;
    this.scriptProcessor = null;
    this.jessibucaChannels = 0;
    if (!processor) return;
    processor.onaudioprocess = null;
    try { processor.disconnect(); } catch { /* 节点可能已经断开 */ }
  }

  private clearJessibucaQueue(): void {
    this.jessibucaQueue = [];
    this.jessibucaPending = [];
    this.jessibucaPendingOffset = 0;
  }

  private scheduleFallback(context: AudioContext, planes: Float32Array[], channels: number, sampleRate: number): void {
    if (!this.gain || !planes[0]) return;
    const channelCount = Math.max(1, Math.min(channels, 2));
    const buffer = context.createBuffer(channelCount, planes[0].length, sampleRate);
    for (let channel = 0; channel < channelCount; channel++) {
      // copyToChannel 的 DOM 声明只接受 ArrayBuffer 视图；重新构造确保不携带 SharedArrayBuffer 泛型。
      buffer.copyToChannel(new Float32Array(planes[channel] ?? planes[0]), channel);
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gain);
    const startAt = Math.max(context.currentTime + 0.02, this.scheduledUntil);
    this.scheduledUntil = startAt + buffer.duration;
    this.scheduledSources.add(source);
    source.onended = () => this.scheduledSources.delete(source);
    source.start(startAt);
  }

  private bufferedSeconds(context: AudioContext): number {
    return Math.max(0, this.scheduledUntil - context.currentTime);
  }

  private postMediaClock(pts: number, playbackRate: number, contextTimeOffset = 0): void {
    const context = this.context;
    const worklet = this.worklet;
    if (!context || !worklet) return;
    worklet.port.postMessage({
      type: 'clock',
      running: true,
      pts,
      // rVFC 可能在画面真正显示前后回调；偏移量把媒体 PTS 锚定到实际显示时刻。
      contextTime: context.currentTime + contextTimeOffset,
      playbackRate: normalizePlaybackRate(playbackRate),
    });
  }

  private clear(): void {
    this.worklet?.port.postMessage({ type: 'clear' });
    this.clearJessibucaQueue();
    this.clearScheduledSources();
  }

  private clearScheduledSources(): void {
    for (const source of this.scheduledSources) {
      try { source.stop(); } catch { /* 已结束 */ }
    }
    this.scheduledSources.clear();
    this.scheduledUntil = this.context?.currentTime ?? 0;
  }

  private applyOutputState(): void {
    this.applyNativeState();
    this.applyGainState();
  }

  private applyNativeState(): void {
    if (!this.nativeMedia) return;
    this.nativeMedia.muted = this.path === 'disabled' || this.muted;
    this.nativeMedia.volume = this.volume;
  }

  private applyGainState(): void {
    const gain = this.gain;
    const context = this.context;
    if (!gain || !context) return;
    const target = this.path === 'wasm' && !this.muted ? this.volume : 0;
    gain.gain.setTargetAtTime(target, context.currentTime, 0.01);
  }

  private report(error: unknown): void {
    const normalized = error instanceof Error ? error : new Error(String(error));
    this.onError?.(normalized);
  }
}

function clampVolume(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 1));
}

function normalizePlaybackRate(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 1;
}
