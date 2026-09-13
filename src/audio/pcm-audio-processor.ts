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

interface QueuedPcm {
  planes: Float32Array[];
  offset: number;
}

class HqPcmAudioProcessor extends AudioWorkletProcessor {
  private queue: QueuedPcm[] = [];

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data as { type?: string; planes?: ArrayBuffer[] };
      if (data.type === 'clear') {
        this.queue = [];
        return;
      }
      if (data.type !== 'pcm' || !data.planes?.length) return;
      const planes = data.planes.map((plane) => new Float32Array(plane));
      if (planes[0]?.length) this.queue.push({ planes, offset: 0 });
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0];
    if (!output?.length) return true;
    for (const channel of output) channel.fill(0);

    let writeOffset = 0;
    const frames = output[0]?.length ?? 0;
    while (writeOffset < frames && this.queue.length) {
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
