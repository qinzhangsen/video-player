import type { AudioConfig } from '../shared/media';
import type { AudioMode, AudioPath, PcmAudioFrame } from './types';
import pcmAudioProcessorUrl from './pcm-audio-processor.ts?worker&url';

const MAX_BUFFERED_SECONDS = 0.5;
const AUDIO_AHEAD_LIMIT_MS = 200;
const AUDIO_BEHIND_LIMIT_MS = -100;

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
 * - wasm：收到 PCM 后通过 AudioWorklet + GainNode 播放；
 * - disabled：完全不输出声音。
 */
export class AudioEngine {
  private path: AudioPath = 'disabled';
  private readonly mode: AudioMode;
  private nativeMedia: HTMLMediaElement | null = null;
  private context: AudioContext | null = null;
  private gain: GainNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private useScheduledFallback = false;
  private scheduledUntil = 0;
  private scheduledSources = new Set<AudioBufferSourceNode>();
  private muted: boolean;
  private volume: number;
  private videoPts: number | null = null;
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
  async configure(_config: AudioConfig): Promise<number> {
    if (this.disposed) return 0;
    if (this.mode === 'native' || this.mode === 'disabled') return 0;
    this.setPath('wasm');
    const context = this.ensureContext();
    if (!context) return 0;
    this.configuredSampleRate = context.sampleRate;
    await this.ensurePcmSink(context);
    return this.configuredSampleRate;
  }

  /**
   * 输入一帧平面 Float32 PCM。音频时间戳明显落后视频时直接丢弃；明显领先时
   * 保留在小队列中，队列上限避免直播延迟持续扩大。
   */
  enqueue(frame: PcmAudioFrame): void {
    if (this.disposed || this.path !== 'wasm' || this.mediaClockSuspended || !frame.planes.length) return;
    const context = this.context;
    if (!context || frame.sampleRate <= 0 || frame.channels <= 0) return;
    const first = frame.planes[0];
    if (!first) return;
    const samples = first.byteLength / Float32Array.BYTES_PER_ELEMENT;
    if (!Number.isFinite(samples) || samples <= 0) return;

    if (this.videoPts !== null) {
      const drift = frame.pts - this.videoPts;
      if (drift < AUDIO_BEHIND_LIMIT_MS) return;
      // 音频领先时仍允许在 0.5 秒队列内累积，超过上限会由下方 clear() 截断。
      if (drift > AUDIO_AHEAD_LIMIT_MS && this.bufferedSeconds(context) >= MAX_BUFFERED_SECONDS) return;
    }

    if (this.bufferedSeconds(context) >= MAX_BUFFERED_SECONDS) this.clear();
    const planes = frame.planes.map((plane) => new Float32Array(plane));
    if (this.worklet) {
      const transfer = planes.map((plane) => plane.buffer as Transferable);
      this.worklet.port.postMessage({
        type: 'pcm',
        pts: frame.pts,
        sampleRate: frame.sampleRate,
        planes,
      }, transfer);
      this.scheduledUntil = Math.max(this.scheduledUntil, context.currentTime) + samples / frame.sampleRate;
      return;
    }
    if (this.useScheduledFallback) this.scheduleFallback(context, planes, frame.channels, frame.sampleRate);
  }

  setVideoClock(pts: number, playbackRate = 1): void {
    if (!Number.isFinite(pts)) return;
    this.videoPts = pts;
    this.mediaClockSuspended = false;
    this.postMediaClock(pts, playbackRate);
  }

  /**
   * 视频暂停、等待数据或跳转时停止 PCM 消费并清空短队列。恢复后的第一帧视频
   * 会通过 setVideoClock() 建立新的 AudioContext/媒体时钟锚点。
   */
  suspendMediaClock(): void {
    if (this.disposed) return;
    this.videoPts = null;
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
    this.mediaClockSuspended = false;
    this.clear();
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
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
    if (this.worklet || this.useScheduledFallback) return;
    if (context.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        // `?worker&url` 让 Vite 先移除 TypeScript 类型并输出可执行 JS，再把 URL 交给 AudioWorklet。
        await context.audioWorklet.addModule(pcmAudioProcessorUrl);
        const node = new AudioWorkletNode(context, 'hq-pcm-audio', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        node.connect(this.gain!);
        this.worklet = node;
        if (this.videoPts !== null && !this.mediaClockSuspended) {
          this.postMediaClock(this.videoPts, 1);
        }
        return;
      } catch (error) {
        this.report(error);
      }
    }
    // 旧版浏览器的降级方案：逐帧 AudioBufferSource 调度。性能较低，但保证仍能出声。
    this.useScheduledFallback = true;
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

  private postMediaClock(pts: number, playbackRate: number): void {
    const context = this.context;
    const worklet = this.worklet;
    if (!context || !worklet) return;
    worklet.port.postMessage({
      type: 'clock',
      running: true,
      pts,
      contextTime: context.currentTime,
      playbackRate: Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1,
    });
  }

  private clear(): void {
    this.worklet?.port.postMessage({ type: 'clear' });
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
