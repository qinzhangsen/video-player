import type { AudioConfig, AudioPacket } from '../shared/media';

export type RawAudioCodec = 'pcma' | 'pcmu' | 'aac';

export interface MediaFrameOptions {
  type: 'media-frame';
  /** 省略时按消息长度和可选魔术字识别字节序。true 强制小端，false 强制大端。 */
  littleEndian?: boolean;
  magic?: number;
  /** 默认按设备枚举识别。也可固定编码或传入自己的 byEncodeType 映射表。 */
  audioCodec?: RawAudioCodec | Partial<Record<number, RawAudioCodec>>;
  /** dwDataLen 是否包含 wExtSize 指定的扩展区。 */
  lengthIncludesExtension?: boolean;
  extensionPosition?: 'before' | 'after';
  /** 无 ADTS 的 AAC 可指定 AudioSpecificConfig，默认 AAC-LC。 */
  aacConfig?: ArrayBuffer;
}

export type RawFrame =
  | { type: 'video'; data: Uint8Array; pts: number }
  | { type: 'audio'; data: Uint8Array; pts: number; codec: RawAudioCodec;
      sampleRate: number; numberOfChannels: number; aacConfig?: ArrayBuffer };

/** 输入完整的单条 WS 消息，时间戳单位为毫秒。返回 null 可丢弃该消息。 */
export type RawPacketParser = (message: Uint8Array) => RawFrame | null;

interface Handlers {
  onRawVideoData?: (data: Uint8Array) => void;
  onAudioConfig?: (config: AudioConfig) => void;
  onAudioPacket?: (packet: AudioPacket) => void;
}

const DEVICE_AUDIO: Partial<Record<number, RawAudioCodec>> = { 203: 'pcma', 207: 'pcmu', 208: 'aac' };
const HEADER_BYTES = 28;

function matchesLength(view: DataView, le: boolean, options: MediaFrameOptions): boolean {
  const declared = view.getUint32(4, le);
  const ext = view.getUint16(24, le);
  const body = view.byteLength - HEADER_BYTES;
  return body > ext && body === declared + (options.lengthIncludesExtension ? 0 : ext);
}

/** 每路连接只在能够唯一判断时记住字节序，避免对称长度导致时间戳被反向读取。 */
function resolveByteOrder(view: DataView, options: MediaFrameOptions, state: { le?: boolean }): boolean {
  const forced = options.littleEndian ?? state.le;
  const allowLE = forced !== false && (options.magic === undefined || view.getUint16(0, true) === options.magic);
  const allowBE = forced !== true && (options.magic === undefined || view.getUint16(0, false) === options.magic);
  if (!allowLE && !allowBE) throw new Error('Invalid MEDIA_FRAME_S magic');
  const le = allowLE && matchesLength(view, true, options);
  const be = allowBE && matchesLength(view, false, options);
  if (!le && !be) {
    throw new Error('Invalid MEDIA_FRAME_S length (bytes=' + view.byteLength
      + ', dwDataLen LE/BE=' + view.getUint32(4, true) + '/' + view.getUint32(4, false)
      + ', wExtSize LE/BE=' + view.getUint16(24, true) + '/' + view.getUint16(24, false) + ')');
  }
  if (le !== be) state.le = le;
  return le;
}

function parseMediaFrame(
  bytes: Uint8Array, options: MediaFrameOptions, order: { le?: boolean }, receiveAudio: boolean, protocol?: string,
): RawFrame | null {
  if (bytes.length < HEADER_BYTES) throw new Error('Truncated MEDIA_FRAME_S header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = view.getUint8(8);
  if (type !== 1 && type !== 2 && !(type === 4 && receiveAudio)) return null;
  const le = resolveByteOrder(view, options, order);
  const ext = view.getUint16(24, le);
  const length = bytes.length - HEADER_BYTES - ext;
  const start = HEADER_BYTES + (options.extensionPosition === 'after' ? 0 : ext);
  const data = bytes.subarray(start, start + length);
  const pts = view.getUint32(16, le);
  const id = view.getUint8(10);
  if (type !== 4) {
    if ((protocol === 'ws-h264' && id !== 1) || (protocol === 'ws-h265' && id !== 2)) {
      throw new Error('MEDIA_FRAME_S video byEncodeType=' + id + ' is incompatible with ' + protocol);
    }
    return { type: 'video', data, pts };
  }
  const mapping = options.audioCodec ?? DEVICE_AUDIO;
  const codec = typeof mapping === 'string' ? mapping : mapping[id];
  if (!codec) throw new Error('Unsupported MEDIA_FRAME_S audio byEncodeType=' + id);
  return {
    type: 'audio', data, pts, codec,
    numberOfChannels: view.getUint8(20), sampleRate: view.getUint16(22, le),
    aacConfig: options.aacConfig,
  };
}

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function prepareAudio(frame: Extract<RawFrame, { type: 'audio' }>) {
  let { data, sampleRate, numberOfChannels, aacConfig } = frame;
  const codec = frame.codec;
  if (codec === 'aac') {
    let profile = 2;
    let index = AAC_RATES.indexOf(sampleRate);
    if (data[0] === 0xff && (data[1]! & 0xf6) === 0xf0) {
      const header = (data[1]! & 1) ? 7 : 9;
      const length = ((data[3]! & 3) << 11) | (data[4]! << 3) | (data[5]! >> 5);
      if (data.length <= header || length !== data.length || (data[6]! & 3)) {
        throw new Error('Expected one complete AAC ADTS frame');
      }
      profile = (data[2]! >> 6) + 1;
      index = (data[2]! >> 2) & 15;
      sampleRate = AAC_RATES[index] ?? 0;
      numberOfChannels = ((data[2]! & 1) << 2) | (data[3]! >> 6);
      data = data.subarray(header);
    }
    if (!aacConfig) {
      if (index < 0) throw new Error('Unsupported AAC sample rate');
      aacConfig = Uint8Array.of((profile << 3) | (index >> 1), (index << 7) | (numberOfChannels << 3)).buffer;
    }
    if (aacConfig.byteLength < 2) throw new Error('Invalid AAC AudioSpecificConfig');
  } else if (codec !== 'pcma' && codec !== 'pcmu') {
    throw new Error('Unsupported raw audio codec');
  }
  if (!Number.isInteger(sampleRate) || sampleRate <= 0 || ![1, 2].includes(numberOfChannels)) {
    throw new Error('Invalid raw audio sample rate or channel count');
  }
  const config: AudioConfig = { codec, sampleRate, numberOfChannels };
  if (codec === 'aac') config.description = aacConfig;
  const samples = codec === 'aac' ? 1024 : data.length / numberOfChannels;
  return { config, data, duration: samples * 1000 / sampleRate };
}

/** 每路连接独立维护配置和时间轴。JMuxer 从 0 开始生成视频时间。 */
export class RawPacketDemuxer {
  private videoPackets = 0;
  private audioPackets = 0;
  private audioEncodeType?: number;
  private configKey = '';
  private videoStart?: number;
  private readonly byteOrder: { le?: boolean } = {};
  private lastError = '';
  private readonly parser: MediaFrameOptions | RawPacketParser;
  private readonly receiveAudio: boolean;
  private readonly handlers: Handlers;
  private readonly onError: (message: string) => void;
  private readonly protocol?: string;

  constructor(
    parser: MediaFrameOptions | RawPacketParser, receiveAudio: boolean,
    handlers: Handlers, onError: (message: string) => void, protocol?: string,
  ) {
    this.parser = parser;
    this.receiveAudio = receiveAudio;
    this.handlers = handlers;
    this.onError = onError;
    this.protocol = protocol;
  }

  reset(): void {
    this.videoPackets = 0;
    this.audioPackets = 0;
    this.audioEncodeType = undefined;
    this.byteOrder.le = undefined;
    this.configKey = '';
    this.videoStart = undefined;
    this.lastError = '';
  }

  getHeaderStats() {
    return {
      rawVideoPackets: this.videoPackets,
      rawAudioPackets: this.audioPackets,
      rawAudioEncodeType: this.audioEncodeType,
    };
  }

  feed(bytes: Uint8Array): void {
    try {
      // 先统计帧头，区分上游未发送音频、关闭音频和编码不兼容。
      if (typeof this.parser !== 'function' && bytes.length >= HEADER_BYTES) {
        if (bytes[8] === 4) {
          this.audioPackets++;
          this.audioEncodeType = bytes[10];
        } else if (bytes[8] === 1 || bytes[8] === 2) {
          this.videoPackets++;
        }
      }
      const frame = typeof this.parser === 'function'
        ? this.parser(bytes) : parseMediaFrame(bytes, this.parser, this.byteOrder, this.receiveAudio, this.protocol);
      if (!frame || (frame.type === 'audio' && !this.receiveAudio)) return;
      if (!Number.isFinite(frame.pts) || !(frame.data instanceof Uint8Array) || !frame.data.length) {
        throw new Error('Invalid raw frame timestamp or payload');
      }
      if (frame.type === 'video') {
        this.videoStart ??= frame.pts;
        this.handlers.onRawVideoData?.(frame.data);
        return;
      }
      const { config, data, duration } = prepareAudio(frame);
      const key = [config.codec, config.sampleRate, config.numberOfChannels,
        config.description && new Uint8Array(config.description)].join(':');
      if (key !== this.configKey) {
        this.handlers.onAudioConfig?.(config);
        this.configKey = key;
      }
      // 首个视频包前没有播放时钟。按 uint32 差值处理设备毫秒计数器回绕。
      if (this.videoStart === undefined) return;
      const pts = (frame.pts - this.videoStart) >>> 0;
      if (pts > 0x7fffffff) return;
      this.handlers.onAudioPacket?.({
        type: 'audio', isKeyFrame: false, pts, dts: pts, duration,
        data: new Uint8Array(data).buffer,
      });
      this.lastError = '';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const key = message.startsWith('Invalid MEDIA_FRAME_S length (') ? 'Invalid MEDIA_FRAME_S length' : message;
      if (key !== this.lastError) this.onError(message);
      this.lastError = key;
    }
  }
}
