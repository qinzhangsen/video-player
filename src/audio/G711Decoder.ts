import type { PcmAudioFrame } from './types';
import type { AudioConfig, AudioPacket } from '../shared/media';

export type G711Codec = Extract<AudioConfig['codec'], 'pcma' | 'pcmu'>;

const G711_SAMPLE_RATE = 8000;

/**
 * 纯 TypeScript G.711 解码器。
 *
 * G.711 每个输入字节恰好对应一个 16 位 PCM 样本，因此用 256 项查找表解码
 * 比逐样本执行位运算更适合多画面场景。解码后的 8 kHz PCM 会被有状态地线性
 * 重采样到 AudioContext 的输出采样率，避免 AudioWorklet 按 48 kHz 消费时变速。
 */
export class G711Decoder {
  private codec: G711Codec | null = null;
  private outputSampleRate = 0;
  private resampler: StreamingLinearResampler | null = null;

  configure(config: AudioConfig, outputSampleRate: number): void {
    if (config.codec !== 'pcma' && config.codec !== 'pcmu') {
      throw new Error(`G711Decoder only accepts PCMA/PCMU, got ${config.codec}`);
    }
    if (config.sampleRate !== G711_SAMPLE_RATE || config.numberOfChannels !== 1) {
      throw new Error(
        `G711Decoder expects 8000 Hz mono input, got ${config.sampleRate} Hz/${config.numberOfChannels} ch`,
      );
    }
    if (!Number.isFinite(outputSampleRate) || outputSampleRate <= 0) {
      throw new Error(`G711Decoder requires a valid output sample rate, got ${outputSampleRate}`);
    }

    const changed = this.codec !== config.codec || this.outputSampleRate !== outputSampleRate;
    this.codec = config.codec;
    this.outputSampleRate = outputSampleRate;
    if (changed) {
      this.resampler = outputSampleRate === G711_SAMPLE_RATE
        ? null
        : new StreamingLinearResampler(G711_SAMPLE_RATE, outputSampleRate);
    }
  }

  decode(packet: AudioPacket): PcmAudioFrame {
    if (!this.codec || this.outputSampleRate <= 0) {
      throw new Error('G711Decoder.decode() called before configure()');
    }
    const source = new Uint8Array(packet.data);
    const table = this.codec === 'pcma' ? PCMA_FLOAT_TABLE : PCMU_FLOAT_TABLE;
    const decoded = new Float32Array(source.length);
    for (let i = 0; i < source.length; i++) decoded[i] = table[source[i]!]!;

    const output = this.resampler?.process(decoded) ?? decoded;
    return {
      pts: packet.pts,
      sampleRate: this.outputSampleRate,
      channels: 1,
      planes: [output.buffer as ArrayBuffer],
    };
  }

  reset(): void {
    this.codec = null;
    this.outputSampleRate = 0;
    this.resampler = null;
  }
}

/** G.711 A-law 字节转有符号 16 位 PCM，导出供协议向量测试复用。 */
export function decodeALawSample(value: number): number {
  const a = (value & 0xff) ^ 0x55;
  let sample = ((a & 0x0f) << 4) + 8;
  const segment = (a & 0x70) >> 4;
  if (segment >= 1) sample += 0x100;
  if (segment > 1) sample <<= segment - 1;
  return (a & 0x80) !== 0 ? sample : -sample;
}

/** G.711 mu-law 字节转有符号 16 位 PCM，导出供协议向量测试复用。 */
export function decodeMuLawSample(value: number): number {
  const u = (~value) & 0xff;
  let sample = ((u & 0x0f) << 3) + 0x84;
  sample <<= (u & 0x70) >> 4;
  return (u & 0x80) !== 0 ? 0x84 - sample : sample - 0x84;
}

function buildDecodeTable(decode: (value: number) => number): Float32Array {
  const table = new Float32Array(256);
  for (let i = 0; i < table.length; i++) table[i] = decode(i) / 32768;
  return table;
}

const PCMA_FLOAT_TABLE = buildDecodeTable(decodeALawSample);
const PCMU_FLOAT_TABLE = buildDecodeTable(decodeMuLawSample);

/**
 * 流式线性重采样器。内部至少保留最后一个源样本，下一包到达后才能完成跨包插值，
 * 从而避免每个 20 ms G.711 包边界都重置相位所产生的周期性爆音。
 */
class StreamingLinearResampler {
  private readonly step: number;
  private buffered = new Float32Array(0);
  private position = 0;

  constructor(inputSampleRate: number, outputSampleRate: number) {
    this.step = inputSampleRate / outputSampleRate;
  }

  process(input: Float32Array): Float32Array {
    if (input.length === 0) return new Float32Array(0);
    const joined = new Float32Array(this.buffered.length + input.length);
    joined.set(this.buffered, 0);
    joined.set(input, this.buffered.length);
    this.buffered = joined;
    if (joined.length < 2) return new Float32Array(0);

    const capacity = Math.max(0, Math.ceil((joined.length - 1 - this.position) / this.step));
    const output = new Float32Array(capacity);
    let written = 0;
    while (this.position < joined.length - 1 && written < output.length) {
      const leftIndex = Math.floor(this.position);
      const fraction = this.position - leftIndex;
      const left = joined[leftIndex]!;
      const right = joined[leftIndex + 1]!;
      output[written++] = left + (right - left) * fraction;
      this.position += this.step;
    }

    // 丢弃已经越过的输入，但保留插值仍会引用的边界样本和小数相位。
    const consumed = Math.min(Math.floor(this.position), joined.length - 1);
    this.buffered = joined.slice(consumed);
    this.position -= consumed;
    return written === output.length ? output : output.slice(0, written);
  }
}
