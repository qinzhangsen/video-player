import type { PcmAudioFrame } from '../audio/types';
import type { AudioConfig, AudioPacket } from '../shared/media';
import type { DecoderAssetOptions } from '../shared/protocol';
import { loadJessibucaWasm, type JessibucaWasmModule } from './JessibucaWasm';

interface WasmAudioCallback {
  setAudioCodec: (codec: number) => void;
  initAudioPlanar: (channels: number, sampleRate: number) => void;
  playAudioPlanar: (data: number, length: number, timestamp: number) => void;
}

interface WasmAudioDecoderOptions {
  assets?: DecoderAssetOptions;
  module?: JessibucaWasmModule;
  onAudio: (frame: PcmAudioFrame) => void;
  onError: (error: Error) => void;
}

/**
 * Jessibuca FFmpeg-WASM AudioDecoder 适配器。
 *
 * 项目解复用层给出的是音频纯载荷；底层 decoder.cpp 约定 FLV AudioTag，因此这里
 * 在进入 WASM 前补回 FLV 音频头。AAC 使用两字节头，PCMA/PCMU 使用一字节头，
 * PCM 回调仍保持与容器无关。
 */
export class WasmAudioDecoder {
  private module: JessibucaWasmModule | null = null;
  private decoder: InstanceType<NonNullable<JessibucaWasmModule['AudioDecoder']>> | null = null;
  private config: AudioConfig | null = null;
  private channels = 0;
  private sampleRate = 0;
  private outputSampleRate = 0;
  private readonly assets?: DecoderAssetOptions;
  private readonly initialModule?: JessibucaWasmModule;
  private readonly onAudio: (frame: PcmAudioFrame) => void;
  private readonly onError: (error: Error) => void;

  constructor(options: WasmAudioDecoderOptions) {
    this.assets = options.assets;
    this.initialModule = options.module;
    this.onAudio = options.onAudio;
    this.onError = options.onError;
  }

  async configure(config: AudioConfig, outputSampleRate = 0): Promise<void> {
    const unchanged = this.config && sameConfig(this.config, config);
    this.outputSampleRate = outputSampleRate;
    if (unchanged && this.decoder) {
      if (outputSampleRate > 0) this.decoder.sample_rate = outputSampleRate;
      return;
    }

    const module = this.module ?? this.initialModule ?? await loadJessibucaWasm(this.assets);
    this.module = module;
    const AudioDecoder = module.AudioDecoder;
    if (!AudioDecoder) throw new Error('decoder.wasm does not export AudioDecoder');
    this.releaseDecoder();

    const callback: WasmAudioCallback = {
      setAudioCodec: () => undefined,
      initAudioPlanar: (channels, sampleRate) => {
        this.channels = Math.max(1, Math.min(channels || config.numberOfChannels, 2));
        this.sampleRate = sampleRate || outputSampleRate || config.sampleRate;
      },
      playAudioPlanar: (data, length, timestamp) => this.copyPlanarPcm(data, length, timestamp),
    };
    const decoder = new AudioDecoder(callback);
    if (outputSampleRate > 0) decoder.sample_rate = outputSampleRate;
    this.decoder = decoder;
    this.config = cloneConfig(config);
    this.channels = Math.max(1, Math.min(config.numberOfChannels, 2));
    this.sampleRate = outputSampleRate || config.sampleRate;

    try {
      decoder.decode(buildSequenceHeader(config), 0);
    } catch (error) {
      this.releaseDecoder();
      throw normalizeError(error);
    }
  }

  decode(packet: AudioPacket): void {
    if (!this.decoder || !this.config) return;
    try {
      this.decoder.decode(buildRawPacket(this.config, packet.data), Math.max(0, Math.floor(packet.pts)));
    } catch (error) {
      this.onError(normalizeError(error));
    }
  }

  reset(): void {
    this.releaseDecoder();
    this.config = null;
    this.channels = 0;
    this.sampleRate = 0;
  }

  close(): void {
    this.reset();
    this.module = null;
  }

  private copyPlanarPcm(data: number, length: number, timestamp: number): void {
    const module = this.module;
    const frameLength = Math.max(0, Math.floor(length));
    if (!module || !this.decoder || frameLength === 0) return;
    const channels = Math.max(1, Math.min(this.channels, 2));
    const planes: ArrayBuffer[] = [];
    try {
      // 当前 public/decoder.js 只把 HEAPU8 挂到 Module；其它视图共享同一 ArrayBuffer，
      // 在这里按 Emscripten 的字节序重建，兼容未导出 HEAPU32/HEAPF32 的构建产物。
      const heapU32 = new Uint32Array(module.HEAPU8.buffer);
      const heapF32 = new Float32Array(module.HEAPU8.buffer);
      const pointerOffset = data >>> 2;
      for (let channel = 0; channel < channels; channel++) {
        const pointer = heapU32[pointerOffset + channel];
        if (pointer === undefined) throw new Error('AudioDecoder returned an incomplete planar PCM pointer array');
        const floatOffset = pointer >>> 2;
        const source = heapF32.subarray(floatOffset, floatOffset + frameLength);
        if (source.length !== frameLength) throw new Error('AudioDecoder PCM pointer exceeds WASM heap');
        // FFmpeg 会复用输出地址，必须在回调同步复制。
        planes.push(source.slice().buffer);
      }
      this.onAudio({
        pts: Math.max(0, Math.floor(timestamp)),
        sampleRate: this.sampleRate || this.outputSampleRate || 48000,
        channels,
        planes,
      });
    } catch (error) {
      this.onError(normalizeError(error));
    }
  }

  private releaseDecoder(): void {
    const decoder = this.decoder;
    this.decoder = null;
    if (!decoder) return;
    try { decoder.clear?.(); } catch { /* 解码器可能已经释放 */ }
    try { decoder.delete?.(); } catch { /* 忽略 */ }
  }
}

function buildSequenceHeader(config: AudioConfig): ArrayBuffer {
  if (config.codec === 'pcma' || config.codec === 'pcmu') {
    // Jessibuca decoder.cpp 第一次收到 G.711 数据时只根据 SoundFormat 初始化
    // FFmpeg codec，不会消费这一包的载荷，因此单独发送一个无载荷头避免丢首帧。
    return Uint8Array.of(
      flvAudioHeader(config.codec === 'pcma' ? 7 : 8, config.sampleRate, config.numberOfChannels),
    ).buffer;
  }
  if (config.codec !== 'aac') {
    throw new Error(`Jessibuca AudioDecoder accepts AAC/PCMA/PCMU input, got ${config.codec}`);
  }
  if (!config.description) throw new Error('AAC audio configuration requires AudioSpecificConfig');
  const description = new Uint8Array(config.description);
  const packet = new Uint8Array(2 + description.length);
  packet[0] = flvAudioHeader(10, config.sampleRate, config.numberOfChannels);
  packet[1] = 0; // AAC sequence header
  packet.set(description, 2);
  return packet.buffer;
}

function buildRawPacket(config: AudioConfig, data: ArrayBuffer): ArrayBuffer {
  if (config.codec === 'pcma' || config.codec === 'pcmu') {
    const payload = new Uint8Array(data);
    const packet = new Uint8Array(1 + payload.length);
    packet[0] = flvAudioHeader(
      config.codec === 'pcma' ? 7 : 8,
      config.sampleRate,
      config.numberOfChannels,
    );
    packet.set(payload, 1);
    return packet.buffer;
  }
  if (config.codec !== 'aac') {
    throw new Error(`Jessibuca AudioDecoder accepts AAC/PCMA/PCMU input, got ${config.codec}`);
  }
  const payload = new Uint8Array(data);
  const packet = new Uint8Array(2 + payload.length);
  packet[0] = flvAudioHeader(10, config.sampleRate, config.numberOfChannels);
  packet[1] = 1; // AAC raw
  packet.set(payload, 2);
  return packet.buffer;
}

function flvAudioHeader(format: number, sampleRate: number, channels: number): number {
  const rateCode = sampleRate <= 8000 ? 0 : sampleRate <= 16000 ? 1 : sampleRate <= 32000 ? 2 : 3;
  return (format << 4) | (rateCode << 2) | 0x02 | (channels > 1 ? 1 : 0);
}

function sameConfig(a: AudioConfig, b: AudioConfig): boolean {
  if (a.codec !== b.codec || a.sampleRate !== b.sampleRate || a.numberOfChannels !== b.numberOfChannels) return false;
  const left = a.description ? new Uint8Array(a.description) : undefined;
  const right = b.description ? new Uint8Array(b.description) : undefined;
  if (!left || !right) return left === right;
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function cloneConfig(config: AudioConfig): AudioConfig {
  return { ...config, description: config.description?.slice(0) };
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
