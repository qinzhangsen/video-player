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

const SYNC_TOLERANCE_MS = 20;
const DISCONTINUITY_MS = 400;

class HqPcmAudioProcessor extends AudioWorkletProcessor {
  private queue: QueuedPcm[] = [];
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
        this.queue = [];
        this.clock = null;
        return;
      }
      if (data.type === 'clock') {
        this.clockRunning = data.running !== false;
        if (!this.clockRunning) {
          this.queue = [];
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
          // MSE 追赶直播或 seek 会造成时间轴跳变，旧 PCM 必须立即丢弃。
          if (Math.abs(next.pts - predicted) > DISCONTINUITY_MS) this.queue = [];
        }
        this.clock = next;
        return;
      }
      if (data.type !== 'pcm' || !data.planes?.length) return;
      const planes = data.planes.map((plane) => new Float32Array(plane));
      if (planes[0]?.length && Number.isFinite(data.pts) && Number.isFinite(data.sampleRate)) {
        this.queue.push({
          planes,
          offset: 0,
          pts: data.pts!,
          sampleRate: data.sampleRate!,
        });
      }
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0];
    if (!output?.length) return true;
    for (const channel of output) channel.fill(0);

    let writeOffset = 0;
    const frames = output[0]?.length ?? 0;
    while (this.clockRunning && writeOffset < frames && this.queue.length) {
      const head = this.queue[0]!;
      const source = head.planes[0];
      if (!source) {
        this.queue.shift();
        continue;
      }
      const available = source.length - head.offset;
      if (available <= 0) {
        this.queue.shift();
        continue;
      }

      if (this.clock) {
        const expectedPts = this.clock.pts
          + (currentTime - this.clock.contextTime) * 1000 * this.clock.playbackRate
          + writeOffset * 1000 / sampleRate;
        const headPts = head.pts + head.offset * 1000 / head.sampleRate;
        const drift = headPts - expectedPts;
        if (drift > SYNC_TOLERANCE_MS) {
          // 音频领先视频时保留队列，本次渲染先输出静音。
          const silenceFrames = Math.min(
            frames - writeOffset,
            Math.max(1, Math.floor(drift * sampleRate / 1000)),
          );
          writeOffset += silenceFrames;
          continue;
        }
        if (drift < -SYNC_TOLERANCE_MS) {
          // 音频落后时跳过已经错过播放窗口的源样本，防止延迟持续累积。
          const skip = Math.min(
            available,
            Math.max(1, Math.floor(-drift * head.sampleRate / 1000)),
          );
          head.offset += skip;
          if (head.offset >= source.length) this.queue.shift();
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
      writeOffset += count;
      if (head.offset >= source.length) this.queue.shift();
    }
    return true;
  }
}

registerProcessor('hq-pcm-audio', HqPcmAudioProcessor);
