/**
 * AudioWorklet 侧的轻量 PCM 队列。
 * 主线程只传递已解码的 Float32 平面，Worklet 按 Web Audio 的渲染量（通常 128 帧）
 * 拉取；缓冲不足时补静音，避免主线程调度抖动造成爆音。
 */

declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  abstract process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}

declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;
declare const currentTime: number;
declare const sampleRate: number;

interface QueuedPcm {
  planes: Float32Array[];
  offset: number;
  pts: number;
  sampleRate: number;
}

interface MediaClockAnchor {
  pts: number;
  contextTime: number;
  playbackRate: number;
}

const START_BUFFER_MS = 80;
const PLAYOUT_DELAY_MS = 80;
const SYNC_TOLERANCE_MS = 60;
const DISCONTINUITY_MS = 400;
const MAX_CLOCK_CORRECTION_MS = 4;
const MAX_QUEUE_MS = 1500;

class HqPcmAudioProcessor extends AudioWorkletProcessor {
  private queue: QueuedPcm[] = [];
  private queuedDurationMs = 0;
  private primed = false;
  private clock: MediaClockAnchor | null = null;
  private clockRunning = true;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data as {
        type?: string;
        planes?: ArrayBuffer[];
        pts?: number;
        sampleRate?: number;
        running?: boolean;
        contextTime?: number;
        playbackRate?: number;
      };
      if (data.type === 'clear') {
        this.clearQueue();
        this.clock = null;
        return;
      }
      if (data.type === 'clock') {
        this.clockRunning = data.running !== false;
        if (!this.clockRunning) {
          this.clearQueue();
          this.clock = null;
          return;
        }
        if (!Number.isFinite(data.pts) || !Number.isFinite(data.contextTime)) return;
        const next: MediaClockAnchor = {
          pts: data.pts!,
          contextTime: data.contextTime!,
          playbackRate: Number.isFinite(data.playbackRate) && data.playbackRate! > 0
            ? data.playbackRate!
            : 1,
        };
        if (this.clock) {
          const predicted = this.clock.pts
            + (next.contextTime - this.clock.contextTime) * 1000 * this.clock.playbackRate;
          const error = next.pts - predicted;
          if (Math.abs(error) > DISCONTINUITY_MS) {
            // MSE 追赶直播或 seek 会造成真正的时间轴跳变，旧 PCM 必须立即丢弃。
            this.clearQueue();
            this.clock = next;
            return;
          }
          // rVFC 回调本身存在调度抖动。每次只吸收少量误差，避免时钟锚点
          // 在相邻视频帧间跳动，进而让 Worklet 反复丢样或补静音。
          const correction = clamp(error, -MAX_CLOCK_CORRECTION_MS, MAX_CLOCK_CORRECTION_MS);
          this.clock = {
            pts: predicted + correction,
            contextTime: next.contextTime,
            playbackRate: next.playbackRate,
          };
          return;
        }
        this.clock = next;
        return;
      }
      if (data.type !== 'pcm' || !data.planes?.length) return;
      const planes = data.planes.map((plane) => new Float32Array(plane));
      if (planes[0]?.length && Number.isFinite(data.pts) && Number.isFinite(data.sampleRate)) {
        const frame: QueuedPcm = {
          planes,
          offset: 0,
          pts: data.pts!,
          sampleRate: data.sampleRate!,
        };
        this.queue.push(frame);
        this.queuedDurationMs += frameDurationMs(frame);
        this.trimQueue();
      }
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0];
    if (!output?.length) return true;
    for (const channel of output) channel.fill(0);

    let writeOffset = 0;
    const frames = output[0]?.length ?? 0;
    if (!this.clockRunning || !this.clock) return true;
    if (!this.primed) {
      if (this.queuedDurationMs < START_BUFFER_MS) return true;
      this.primed = true;
    }

    while (this.clockRunning && writeOffset < frames && this.queue.length) {
      const head = this.queue[0]!;
      const source = head.planes[0];
      if (!source) {
        this.removeHead();
        continue;
      }
      const available = source.length - head.offset;
      if (available <= 0) {
        this.removeHead();
        continue;
      }

      if (this.clock) {
        const expectedPts = this.clock.pts
          + (currentTime - this.clock.contextTime) * 1000 * this.clock.playbackRate
          + writeOffset * 1000 / sampleRate
          - PLAYOUT_DELAY_MS;
        const headPts = head.pts + head.offset * 1000 / head.sampleRate;
        const drift = headPts - expectedPts;
        if (drift > SYNC_TOLERANCE_MS) {
          // 音频领先视频时保留队列，本次渲染先输出静音。
          const silenceFrames = Math.min(
            frames - writeOffset,
            Math.max(1, Math.floor((drift - SYNC_TOLERANCE_MS) * sampleRate / 1000)),
          );
          writeOffset += silenceFrames;
          continue;
        }
        if (drift < -SYNC_TOLERANCE_MS) {
          // 音频落后时跳过已经错过播放窗口的源样本，防止延迟持续累积。
          const skip = Math.min(
            available,
            Math.max(1, Math.floor((-drift - SYNC_TOLERANCE_MS) * head.sampleRate / 1000)),
          );
          head.offset += skip;
          this.queuedDurationMs = Math.max(0, this.queuedDurationMs - skip * 1000 / head.sampleRate);
          if (head.offset >= source.length) this.removeHead();
          continue;
        }
      }

      const count = Math.min(available, frames - writeOffset);
      for (let channel = 0; channel < output.length; channel++) {
        // 单声道内容复制到全部输出声道；多声道缺失时使用第一声道兜底。
        const input = head.planes[channel] ?? source;
        output[channel]!.set(input.subarray(head.offset, head.offset + count), writeOffset);
      }
      head.offset += count;
      this.queuedDurationMs = Math.max(0, this.queuedDurationMs - count * 1000 / head.sampleRate);
      writeOffset += count;
      if (head.offset >= source.length) this.removeHead();
    }
    if (this.queue.length === 0) this.primed = false;
    return true;
  }

  private clearQueue(): void {
    this.queue = [];
    this.queuedDurationMs = 0;
    this.primed = false;
  }

  private removeHead(): void {
    const head = this.queue.shift();
    if (!head) return;
    this.queuedDurationMs = Math.max(0, this.queuedDurationMs - frameDurationMs(head));
  }

  private trimQueue(): void {
    // 队列上限由真实 PCM 时长计算，不再依赖主线程无法感知的 Worklet 消费估值。
    while (this.queuedDurationMs > MAX_QUEUE_MS && this.queue.length > 1) {
      // 严格视频同步路径保留马上要与画面对齐的队首音频，丢弃最远的队尾。
      const tail = this.queue.pop();
      if (tail) {
        this.queuedDurationMs = Math.max(0, this.queuedDurationMs - frameDurationMs(tail));
      }
    }
  }
}

registerProcessor('hq-pcm-audio', HqPcmAudioProcessor);

function frameDurationMs(frame: QueuedPcm): number {
  const total = frame.planes[0]?.length ?? 0;
  return Math.max(0, total - frame.offset) * 1000 / frame.sampleRate;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
