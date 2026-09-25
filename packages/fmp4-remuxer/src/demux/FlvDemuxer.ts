import { parseAdtsHeader, stripAdtsHeader } from '../codec/adts.js';
import { isAnnexB, splitAnnexB } from '../codec/annexB.js';
import { buildAvcCodecString, parseSps } from '../codec/avcConfig.js';
import { buildHevcCodecString, buildHevcDescription, parseHevcSps } from '../codec/hevcConfig.js';
import { H264NalUnitType, H265NalUnitType } from '../codec/nalu.js';
import { parseSeiMessages } from '../codec/sei.js';
import { ChunkQueue } from './ChunkQueue.js';
import { DemuxerEmitter } from './DemuxerEmitter.js';
import { parseAmf0ScriptData } from './amf0.js';
import type {
  AmfValue,
  AudioTrackConfig,
  DemuxError,
  DemuxFeedContext,
  DemuxFeedResult,
  DemuxMediaInfo,
  FlvDemuxerOptions,
  FlvProbeResult,
  StreamingDemuxer,
  VideoTrackConfig,
} from './types.js';

const TAG_AUDIO = 8;
const TAG_VIDEO = 9;
const TAG_SCRIPT = 18;
const SOUND_G711_A = 7;
const SOUND_G711_U = 8;
const SOUND_AAC = 10;
const CODEC_AVC = 7;
const CODEC_HEVC = 12;
const DEFAULT_MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_TAG_SIZE = 16 * 1024 * 1024;
const DEFAULT_FPS = 23.976;

interface PendingTag {
  type: number;
  dataSize: number;
  timestamp: number;
  position: number;
}

/**
 * 统一的流式 FLV demuxer。
 *
 * 输入可以在任意字节位置切片；输出保持 FLV 原始毫秒时间轴和长度前缀 NALU，
 * 从而同时适配 WebCodecs、WASM 解码与 fMP4 remux。
 */
export class FlvDemuxer extends DemuxerEmitter implements StreamingDemuxer {
  private readonly queue = new ChunkQueue();
  private readonly maxBufferedBytes: number;
  private readonly maxTagSize: number;
  private readonly validatePreviousTagSize: boolean;
  private readonly audioOnly: boolean;

  private headerParsed = false;
  private pendingTag: PendingTag | null = null;
  private absoluteOffset = 0;
  private timestampBase = 0;
  private hasAudio = false;
  private hasVideo = false;
  private duration = 0;
  private metadata: Record<string, AmfValue> | undefined;
  private metadataFrameRate = 0;
  private audioDataRate: number | undefined;
  private videoDataRate: number | undefined;
  private keyframesIndex: DemuxMediaInfo['keyframesIndex'];
  private videoConfig: VideoTrackConfig | null = null;
  private audioConfig: AudioTrackConfig | null = null;
  private externalAudioCodec: 'pcma' | 'pcmu' | null = null;
  private externalAudioGeneration = 0;
  private videoGeneration = 0;
  private audioGeneration = 0;
  private lastVideoConfigBytes: Uint8Array | null = null;
  private lastAudioConfigBytes: Uint8Array | null = null;
  private destroyed = false;

  constructor(options: FlvDemuxerOptions = {}) {
    super();
    this.maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    this.maxTagSize = options.maxTagSize ?? DEFAULT_MAX_TAG_SIZE;
    this.validatePreviousTagSize = options.validatePreviousTagSize ?? true;
    this.audioOnly = options.audioOnly ?? false;
  }

  static probe(input: ArrayBuffer | Uint8Array): FlvProbeResult {
    const data = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (data.byteLength < 9) return { match: false, needMoreData: true };
    if (data[0] !== 0x46 || data[1] !== 0x4c || data[2] !== 0x56 || data[3] !== 1) {
      return { match: false };
    }
    const dataOffset = readU32BE(data, 5);
    if (dataOffset < 9) return { match: false };
    if (data.byteLength < dataOffset) return { match: false, needMoreData: true };
    return {
      match: true,
      consumed: dataOffset,
      dataOffset,
      hasAudioTrack: (data[4]! & 4) !== 0,
      hasVideoTrack: (data[4]! & 1) !== 0,
    };
  }

  feed(data: Uint8Array, context: DemuxFeedContext = {}): DemuxFeedResult {
    if (this.destroyed) throw new Error('FlvDemuxer: destroyed');
    if (context.discontinuity) this.resetStreamState();
    if (Number.isFinite(context.timestampBase)) this.timestampBase = context.timestampBase!;
    if (this.queue.byteLength === 0 && Number.isFinite(context.byteOffset)) {
      this.absoluteOffset = context.byteOffset!;
    }
    this.queue.push(data);
    if (this.queue.byteLength > this.maxBufferedBytes) {
      this.emitError({
        code: 'DEMUX_BUFFER_OVERFLOW',
        severity: 'fatal',
        message: `FLV buffered bytes exceed ${this.maxBufferedBytes}`,
        byteOffset: this.absoluteOffset,
      });
      this.queue.clear();
      return { consumed: data.byteLength, bufferedBytes: 0, parsedTags: 0 };
    }

    let parsedTags = 0;
    if (!this.headerParsed && !this.parseHeader()) {
      return { consumed: data.byteLength, bufferedBytes: this.queue.byteLength, parsedTags };
    }

    while (true) {
      if (!this.pendingTag) {
        if (this.queue.byteLength < 15) break;
        const previousTagSize = this.queue.peekUint32BE(0);
        this.consume(4);
        const type = this.queue.peekUint8(0);
        const dataSize = this.queue.peekUint24BE(1);
        if (dataSize > this.maxTagSize) {
          this.emitError({
            code: 'FLV_TAG_TOO_LARGE',
            severity: 'fatal',
            message: `FLV tag size ${dataSize} exceeds ${this.maxTagSize}`,
            byteOffset: this.absoluteOffset,
            tagType: type,
          });
          this.queue.clear();
          break;
        }
        const timestamp = this.queue.peekUint24BE(4) + this.queue.peekUint8(7) * 0x1000000;
        this.pendingTag = { type, dataSize, timestamp, position: this.absoluteOffset };
        this.consume(11);
        if (this.validatePreviousTagSize && previousTagSize !== 0 && previousTagSize < 11) {
          this.emitError({
            code: 'FLV_PREVIOUS_TAG_SIZE_MISMATCH',
            severity: 'warning',
            message: `Invalid PreviousTagSize ${previousTagSize}`,
            byteOffset: this.absoluteOffset - 15,
          });
        }
      }

      const tag = this.pendingTag;
      if (this.queue.byteLength < tag.dataSize + 4) break;
      const body = this.queue.read(tag.dataSize);
      this.absoluteOffset += tag.dataSize;
      const nextPreviousTagSize = this.queue.peekUint32BE(0);
      if (this.validatePreviousTagSize && nextPreviousTagSize !== 11 + tag.dataSize) {
        this.emitError({
          code: 'FLV_PREVIOUS_TAG_SIZE_MISMATCH',
          severity: 'warning',
          message: `Expected PreviousTagSize ${11 + tag.dataSize}, got ${nextPreviousTagSize}`,
          byteOffset: this.absoluteOffset,
          tagType: tag.type,
        });
      }
      this.routeTag(tag, body);
      this.pendingTag = null;
      parsedTags += 1;
      // 下一个循环把当前 PreviousTagSize 作为下一 Tag 的前缀消费。
    }

    return { consumed: data.byteLength, bufferedBytes: this.queue.byteLength, parsedTags };
  }

  flush(): void {
    // FLV Tag 必须完整后才能输出；残留半包不能构造合法 sample。
  }

  reset(): void {
    this.resetStreamState();
    this.videoConfig = null;
    this.audioConfig = null;
    this.externalAudioCodec = null;
    this.lastVideoConfigBytes = null;
    this.lastAudioConfigBytes = null;
    this.metadata = undefined;
    this.metadataFrameRate = 0;
    this.audioDataRate = undefined;
    this.videoDataRate = undefined;
    this.keyframesIndex = undefined;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.reset();
    this.destroyed = true;
    this.removeAllListeners();
  }

  private resetStreamState(): void {
    this.queue.clear();
    this.headerParsed = false;
    this.pendingTag = null;
    this.absoluteOffset = 0;
  }

  private parseHeader(): boolean {
    if (this.queue.byteLength < 9) return false;
    if (this.queue.peekUint8(0) !== 0x46
      || this.queue.peekUint8(1) !== 0x4c
      || this.queue.peekUint8(2) !== 0x56
      || this.queue.peekUint8(3) !== 1) {
      this.emitError({
        code: 'FLV_INVALID_SIGNATURE',
        severity: 'fatal',
        message: 'Input is not an FLV stream',
        byteOffset: this.absoluteOffset,
      });
      this.queue.clear();
      return false;
    }
    const dataOffset = this.queue.peekUint32BE(5);
    if (dataOffset < 9) {
      this.emitError({
        code: 'FLV_INVALID_DATA_OFFSET',
        severity: 'fatal',
        message: `Invalid FLV data offset ${dataOffset}`,
      });
      return false;
    }
    if (this.queue.byteLength < dataOffset) return false;
    this.hasAudio = (this.queue.peekUint8(4) & 4) !== 0;
    this.hasVideo = (this.queue.peekUint8(4) & 1) !== 0;
    this.consume(dataOffset);
    this.headerParsed = true;
    this.emitMediaInfo();
    return true;
  }

  private routeTag(tag: PendingTag, body: Uint8Array): void {
    try {
      switch (tag.type) {
        case TAG_VIDEO:
          if (!this.audioOnly) this.parseVideoTag(body, tag.timestamp, tag.position);
          else this.observeVideoTimestamp(body, tag.timestamp);
          break;
        case TAG_AUDIO:
          this.parseAudioTag(body, tag.timestamp);
          break;
        case TAG_SCRIPT:
          this.parseScriptData(body);
          break;
        default:
          break;
      }
    } catch (error) {
      this.emitError({
        code: tag.type === TAG_SCRIPT
          ? 'AMF_INVALID'
          : tag.type === TAG_AUDIO ? 'AAC_CONFIG_INVALID' : 'AVC_CONFIG_INVALID',
        severity: 'recoverable',
        message: error instanceof Error ? error.message : String(error),
        byteOffset: tag.position,
        tagType: tag.type,
        detail: error,
      });
    }
  }

  private parseScriptData(body: Uint8Array): void {
    const scriptData = parseAmf0ScriptData(body);
    const value = scriptData.onMetaData;
    if (value && !Array.isArray(value) && !(value instanceof Date) && typeof value === 'object') {
      const metadata = value as Record<string, AmfValue>;
      // 在同步回调前提取嵌套 keyframes，避免使用方修改 AMF 对象影响核心状态。
      this.keyframesIndex = parseKeyframesIndex(metadata.keyframes, this.timestampBase);
      this.metadata = { ...metadata, keyframes: null };

      if (typeof metadata.hasAudio === 'boolean') this.hasAudio = metadata.hasAudio;
      if (typeof metadata.hasVideo === 'boolean') this.hasVideo = metadata.hasVideo;
      if (typeof metadata.audiodatarate === 'number') this.audioDataRate = metadata.audiodatarate;
      if (typeof metadata.videodatarate === 'number') this.videoDataRate = metadata.videodatarate;
      if (typeof metadata.duration === 'number' && Number.isFinite(metadata.duration)) {
        this.duration = Math.max(0, Math.floor(metadata.duration * 1000));
      }
      if (typeof metadata.framerate === 'number' && metadata.framerate > 0) {
        this.metadataFrameRate = metadata.framerate;
      }
      // 与 mpegts.js 保持顺序：先 METADATA，再 MEDIA_INFO，最后 SCRIPTDATA。
      this.emit('metadata', { ...metadata });
      this.emitMediaInfo();
    }
    this.emit('scriptData', scriptData);
  }

  private parseVideoTag(body: Uint8Array, timestamp: number, position: number): void {
    if (body.byteLength < 1) return;
    const spec = body[0]!;
    const enhanced = (spec & 0x80) !== 0;
    const frameType = (spec >>> 4) & 7;
    if (enhanced) {
      if (body.byteLength < 5) return;
      const packetType = spec & 0x0f;
      const fourcc = String.fromCharCode(body[1]!, body[2]!, body[3]!, body[4]!);
      if (fourcc !== 'hvc1') {
        this.emitUnsupportedVideo(fourcc, position);
        return;
      }
      const payload = body.subarray(5);
      if (packetType === 0) this.setHevcConfig(payload);
      else if (packetType === 1 && payload.byteLength >= 3) {
        this.emitVideoSample('hevc', payload.subarray(3), timestamp, signed24(payload, 0), frameType, position);
      } else if (packetType === 3) {
        this.emitVideoSample('hevc', payload, timestamp, 0, frameType, position);
      }
      return;
    }

    const codecId = spec & 0x0f;
    if (body.byteLength < 5) return;
    const packetType = body[1]!;
    const cts = signed24(body, 2);
    const payload = body.subarray(5);
    if (codecId === CODEC_AVC) {
      if (packetType === 0) this.setAvcConfig(payload);
      else if (packetType === 1) this.emitVideoSample('avc', payload, timestamp, cts, frameType, position);
    } else if (codecId === CODEC_HEVC) {
      if (packetType === 0) this.setHevcConfig(payload);
      else if (packetType === 1) this.emitVideoSample('hevc', payload, timestamp, cts, frameType, position);
    } else {
      this.emitUnsupportedVideo(String(codecId), position);
    }
  }

  private observeVideoTimestamp(body: Uint8Array, timestamp: number): void {
    if (body.byteLength < 1) return;
    const enhanced = (body[0]! & 0x80) !== 0;
    const cts = enhanced && body.byteLength >= 8 && (body[0]! & 0x0f) === 1
      ? signed24(body, 5)
      : !enhanced && body.byteLength >= 5 && body[1] === 1
        ? signed24(body, 2)
        : null;
    if (cts === null) return;
    const dts = this.timestampBase + timestamp;
    this.emit('videoTimestamp', { dts, pts: dts + cts });
  }

  private setAvcConfig(payload: Uint8Array): void {
    if (payload.byteLength < 7 || payload[0] !== 1) throw new Error('Invalid AVCDecoderConfigurationRecord');
    if (bytesEqual(this.lastVideoConfigBytes, payload)) return;
    const lengthSize = ((payload[4]! & 3) + 1) as 1 | 2 | 3 | 4;
    const { sps } = parseAvcConfig(payload);
    const info = parseSps(sps);
    // 保留设备发来的完整 AVCDecoderConfigurationRecord；解析 SPS/PPS 只用于
    // 提取 codec/尺寸，不能丢掉多参数集或扩展 profile 字段。
    const decoderConfig = payload.slice();
    this.videoGeneration += 1;
    const frameRate = info.fps > 0 ? info.fps : this.metadataFrameRate || DEFAULT_FPS;
    const config: VideoTrackConfig = {
      type: 'video', trackId: 1, codec: 'avc', codecString: buildAvcCodecString(info),
      timescale: 1000, duration: this.duration, codedWidth: info.width, codedHeight: info.height,
      presentWidth: info.presentWidth, presentHeight: info.height, frameRate,
      frameRateFixed: info.fps > 0 ? info.fpsFixed : this.metadataFrameRate > 0,
      frameRateNumerator: info.fps > 0 ? info.fpsNumerator : Math.round(frameRate * 1000),
      frameRateDenominator: info.fps > 0 ? info.fpsDenominator : 1000,
      refSampleDuration: 1000 / frameRate, decoderConfig, naluLengthSize: lengthSize,
      profile: info.profile, level: info.level, bitDepth: info.bitDepth,
      refFrames: info.refFrames, chromaFormat: info.chromaFormatIdc,
      chromaFormatString: info.chromaFormat, sarNum: info.sarNum, sarDen: info.sarDen,
      generation: this.videoGeneration,
    };
    this.publishVideoConfig(config, payload);
  }

  private setHevcConfig(payload: Uint8Array): void {
    if (bytesEqual(this.lastVideoConfigBytes, payload)) return;
    let decoderConfig: Uint8Array;
    let naluLengthSize: 1 | 2 | 3 | 4 = 4;
    let nalus: Uint8Array[];
    if (isAnnexB(payload)) {
      nalus = splitAnnexB(payload);
      const vps = nalus.find((nalu) => hevcType(nalu) === H265NalUnitType.Vps);
      const sps = nalus.find((nalu) => hevcType(nalu) === H265NalUnitType.Sps);
      const pps = nalus.find((nalu) => hevcType(nalu) === H265NalUnitType.Pps);
      if (!vps || !sps || !pps) throw new Error('HEVC sequence header is missing VPS/SPS/PPS');
      const info = parseHevcSps(sps);
      decoderConfig = new Uint8Array(buildHevcDescription(vps, sps, pps, info, 3));
    } else {
      if (payload.byteLength < 23) throw new Error('Invalid HEVCDecoderConfigurationRecord');
      naluLengthSize = ((payload[21]! & 3) + 1) as 1 | 2 | 3 | 4;
      nalus = parseHevcConfigNalus(payload);
      decoderConfig = payload.slice();
    }
    const sps = nalus.find((nalu) => hevcType(nalu) === H265NalUnitType.Sps);
    if (!sps) throw new Error('HEVC sequence header is missing SPS');
    const info = parseHevcSps(sps);
    this.videoGeneration += 1;
    const frameRate = info.fps > 0 ? info.fps : this.metadataFrameRate || DEFAULT_FPS;
    const config: VideoTrackConfig = {
      type: 'video', trackId: 1, codec: 'hevc', codecString: buildHevcCodecString(info),
      timescale: 1000, duration: this.duration, codedWidth: info.width, codedHeight: info.height,
      presentWidth: info.presentWidth, presentHeight: info.height, frameRate,
      frameRateFixed: info.fps > 0 ? info.fpsFixed : this.metadataFrameRate > 0,
      frameRateNumerator: info.fps > 0 ? info.fpsNumerator : Math.round(frameRate * 1000),
      frameRateDenominator: info.fps > 0 ? info.fpsDenominator : 1000,
      refSampleDuration: 1000 / frameRate, decoderConfig, naluLengthSize,
      profile: info.profile, level: info.level, bitDepth: info.bitDepth,
      refFrames: info.refFrames, chromaFormat: info.chromaFormatIdc,
      chromaFormatString: info.chromaFormat, sarNum: info.sarNum, sarDen: info.sarDen,
      generation: this.videoGeneration,
    };
    this.publishVideoConfig(config, payload);
  }

  private publishVideoConfig(config: VideoTrackConfig, source: Uint8Array): void {
    const reason = this.videoConfig ? 'changed' : 'initial';
    this.videoConfig = config;
    this.lastVideoConfigBytes = source.slice();
    this.hasVideo = true;
    this.emit('trackConfig', { type: 'video', reason, generation: config.generation, config });
    this.emitMediaInfo();
  }

  private emitVideoSample(
    codec: 'avc' | 'hevc', data: Uint8Array, timestamp: number, cts: number,
    frameType: number, position: number,
  ): void {
    const config = this.videoConfig;
    if (!config || config.codec !== codec || data.byteLength === 0) return;
    const units = inspectLengthPrefixed(data, config.naluLengthSize, codec);
    if (!units.valid || units.types.length === 0) {
      this.emitError({
        code: codec === 'avc' ? 'AVC_NALU_INVALID' : 'HEVC_NALU_INVALID',
        severity: 'recoverable', message: `Malformed ${codec.toUpperCase()} length-prefixed NALU`,
        byteOffset: position, codec,
      });
      return;
    }
    const randomAccess = codec === 'avc'
      ? units.types.includes(H264NalUnitType.SliceIdr)
      : units.types.some((type) => type >= H265NalUnitType.BlaWLp && type <= H265NalUnitType.CraNut);
    const dts = this.timestampBase + timestamp;
    for (const unit of units.units) {
      const isSei = codec === 'avc'
        ? unit.type === H264NalUnitType.Sei
        : unit.type === H265NalUnitType.PrefixSei || unit.type === H265NalUnitType.SuffixSei;
      if (!isSei) continue;
      const seiCodec = codec === 'avc' ? 'h264' : 'h265';
      for (const message of parseSeiMessages(unit.data, dts + cts, seiCodec)) {
        this.emit('sei', message);
      }
    }
    this.emit('videoTimestamp', { dts, pts: dts + cts });
    this.emit('videoSample', {
      type: 'video', codec, dts, pts: dts + cts, cts,
      isKeyframe: frameType === 1 || randomAccess,
      data, naluLengthSize: config.naluLengthSize,
      filePosition: position, configGeneration: config.generation,
    });
  }

  private parseAudioTag(body: Uint8Array, timestamp: number): void {
    if (body.byteLength < 1) return;
    const soundFormat = body[0]! >>> 4;
    const channelCount = (body[0]! & 1) === 0 ? 1 : 2;
    if (soundFormat === SOUND_G711_A || soundFormat === SOUND_G711_U) {
      const codec = soundFormat === SOUND_G711_A ? 'pcma' : 'pcmu';
      if (this.externalAudioCodec !== codec) {
        this.externalAudioCodec = codec;
        this.externalAudioGeneration += 1;
        this.emit('externalAudioConfig', {
          codec, sampleRate: 8000, channelCount, generation: this.externalAudioGeneration,
        });
        this.emitMediaInfo();
      }
      const data = body.subarray(1);
      const dts = this.timestampBase + timestamp;
      this.emit('externalAudioSample', {
        codec, dts, pts: dts, duration: data.byteLength * 1000 / (8000 * channelCount),
        data, configGeneration: this.externalAudioGeneration,
      });
      return;
    }
    if (soundFormat !== SOUND_AAC) {
      this.emitError({
        code: 'FLV_UNSUPPORTED_AUDIO_CODEC', severity: 'warning',
        message: `Unsupported FLV audio codec ${soundFormat}`, codec: String(soundFormat),
      });
      return;
    }
    if (body.byteLength < 2) return;
    const packetType = body[1]!;
    const payload = body.subarray(2);
    if (packetType === 0) this.setAacConfig(payload);
    else if (packetType === 1 && this.audioConfig) {
      const adts = parseAdtsHeader(payload);
      const data = adts ? stripAdtsHeader(payload) : payload;
      const sampleRate = adts?.sampleRate || this.audioConfig.sampleRate;
      const duration = 1024 * 1000 / sampleRate;
      const dts = this.timestampBase + timestamp;
      this.emit('audioSample', {
        type: 'audio', codec: 'aac', dts, pts: dts, duration, data,
        configGeneration: this.audioConfig.generation,
      });
    }
  }

  private setAacConfig(payload: Uint8Array): void {
    if (payload.byteLength < 2) throw new Error('AAC AudioSpecificConfig is too short');
    if (bytesEqual(this.lastAudioConfigBytes, payload)) return;
    const aot = payload[0]! >>> 3;
    const sampleRateIndex = ((payload[0]! & 7) << 1) | (payload[1]! >>> 7);
    const sampleRates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    const sampleRate = sampleRates[sampleRateIndex];
    const channelCount = (payload[1]! >>> 3) & 15;
    if (!sampleRate || channelCount === 0) throw new Error('Invalid AAC AudioSpecificConfig');
    const decoderConfig = payload.slice();
    this.audioGeneration += 1;
    const config: AudioTrackConfig = {
      type: 'audio', trackId: 2, codec: 'aac', codecString: `mp4a.40.${aot}`,
      timescale: 1000, duration: this.duration, sampleRate, channelCount,
      refSampleDuration: 1024 * 1000 / sampleRate, decoderConfig,
      generation: this.audioGeneration,
    };
    const reason = this.audioConfig ? 'changed' : 'initial';
    this.audioConfig = config;
    this.lastAudioConfigBytes = payload.slice();
    this.hasAudio = true;
    this.emit('trackConfig', { type: 'audio', reason, generation: config.generation, config });
    this.emitMediaInfo();
  }

  private emitMediaInfo(): void {
    const info: DemuxMediaInfo = {
      duration: this.duration,
      hasAudio: this.hasAudio,
      hasVideo: this.hasVideo,
    };
    if (this.videoConfig) {
      info.videoCodec = this.videoConfig.codecString;
      info.width = this.videoConfig.codedWidth;
      info.height = this.videoConfig.codedHeight;
      info.fps = this.videoConfig.frameRate;
      info.profile = this.videoConfig.profile;
      info.level = this.videoConfig.level;
      info.bitDepth = this.videoConfig.bitDepth;
      info.refFrames = this.videoConfig.refFrames;
      info.chromaFormat = this.videoConfig.chromaFormatString;
      info.sarNum = this.videoConfig.sarNum;
      info.sarDen = this.videoConfig.sarDen;
    } else if (this.metadata) {
      if (typeof this.metadata.width === 'number') info.width = this.metadata.width;
      if (typeof this.metadata.height === 'number') info.height = this.metadata.height;
      if (this.metadataFrameRate > 0) info.fps = this.metadataFrameRate;
    }
    info.audioDataRate = this.audioDataRate;
    info.videoDataRate = this.videoDataRate;
    info.metadata = this.metadata;
    info.hasKeyframesIndex = Boolean(this.keyframesIndex);
    info.keyframesIndex = this.keyframesIndex ?? null;
    if (this.audioConfig) {
      info.audioCodec = this.audioConfig.codecString;
      info.audioSampleRate = this.audioConfig.sampleRate;
      info.audioChannelCount = this.audioConfig.channelCount;
    } else if (this.externalAudioCodec) {
      info.audioCodec = this.externalAudioCodec;
      info.audioSampleRate = 8000;
      info.audioChannelCount = 1;
    }
    const codecs = [info.videoCodec, this.externalAudioCodec ? undefined : info.audioCodec].filter(Boolean);
    if (codecs.length > 0) info.mimeType = `video/x-flv; codecs="${codecs.join(',')}"`;
    this.emit('mediaInfo', info);
  }

  private emitUnsupportedVideo(codec: string, position: number): void {
    this.emitError({
      code: 'FLV_UNSUPPORTED_VIDEO_CODEC', severity: 'warning',
      message: `Unsupported FLV video codec ${codec}`, codec, byteOffset: position,
    });
  }

  private emitError(error: DemuxError): void {
    this.emit('error', error);
  }

  private consume(length: number): void {
    this.queue.skip(length);
    this.absoluteOffset += length;
  }
}

function readU32BE(data: Uint8Array, offset: number): number {
  return (data[offset]! * 0x1000000
    + (data[offset + 1]! << 16)
    + (data[offset + 2]! << 8)
    + data[offset + 3]!) >>> 0;
}

function signed24(data: Uint8Array, offset: number): number {
  const value = (data[offset]! << 16) | (data[offset + 1]! << 8) | data[offset + 2]!;
  return value > 0x7fffff ? value - 0x1000000 : value;
}

function parseAvcConfig(data: Uint8Array): { sps: Uint8Array; pps: Uint8Array } {
  let offset = 6;
  const spsCount = data[5]! & 31;
  let sps: Uint8Array | null = null;
  for (let index = 0; index < spsCount; index += 1) {
    if (offset + 2 > data.byteLength) break;
    const length = (data[offset]! << 8) | data[offset + 1]!;
    offset += 2;
    if (offset + length > data.byteLength) break;
    sps ??= data.subarray(offset, offset + length);
    offset += length;
  }
  if (!sps || offset >= data.byteLength) throw new Error('AVC config is missing SPS');
  const ppsCount = data[offset++]!;
  let pps: Uint8Array | null = null;
  for (let index = 0; index < ppsCount; index += 1) {
    if (offset + 2 > data.byteLength) break;
    const length = (data[offset]! << 8) | data[offset + 1]!;
    offset += 2;
    if (offset + length > data.byteLength) break;
    pps ??= data.subarray(offset, offset + length);
    offset += length;
  }
  if (!pps) throw new Error('AVC config is missing PPS');
  return { sps, pps };
}

function parseHevcConfigNalus(data: Uint8Array): Uint8Array[] {
  const nalus: Uint8Array[] = [];
  const arrayCount = data[22]!;
  let offset = 23;
  for (let arrayIndex = 0; arrayIndex < arrayCount; arrayIndex += 1) {
    if (offset + 3 > data.byteLength) throw new Error('Truncated HEVC array header');
    const count = (data[offset + 1]! << 8) | data[offset + 2]!;
    offset += 3;
    for (let index = 0; index < count; index += 1) {
      if (offset + 2 > data.byteLength) throw new Error('Truncated HEVC NALU length');
      const length = (data[offset]! << 8) | data[offset + 1]!;
      offset += 2;
      if (offset + length > data.byteLength) throw new Error('Truncated HEVC NALU');
      nalus.push(data.subarray(offset, offset + length));
      offset += length;
    }
  }
  return nalus;
}

function inspectLengthPrefixed(
  data: Uint8Array,
  lengthSize: 1 | 2 | 3 | 4,
  codec: 'avc' | 'hevc',
): { valid: boolean; types: number[]; units: Array<{ type: number; data: Uint8Array }> } {
  const types: number[] = [];
  const units: Array<{ type: number; data: Uint8Array }> = [];
  let offset = 0;
  while (offset + lengthSize <= data.byteLength) {
    let length = 0;
    for (let index = 0; index < lengthSize; index += 1) length = length * 256 + data[offset + index]!;
    offset += lengthSize;
    if (length <= 0 || offset + length > data.byteLength) return { valid: false, types, units };
    const byte = data[offset]!;
    const type = codec === 'avc' ? byte & 31 : (byte >>> 1) & 63;
    types.push(type);
    units.push({ type, data: data.subarray(offset, offset + length) });
    offset += length;
  }
  return { valid: offset === data.byteLength, types, units };
}

function parseKeyframesIndex(value: AmfValue, timestampBase: number): DemuxMediaInfo['keyframesIndex'] {
  if (!value || Array.isArray(value) || value instanceof Date || typeof value !== 'object') return null;
  const keyframes = value as Record<string, AmfValue>;
  if (!Array.isArray(keyframes.times) || !Array.isArray(keyframes.filepositions)) return null;
  const times: number[] = [];
  const filepositions: number[] = [];
  const count = Math.min(keyframes.times.length, keyframes.filepositions.length);
  // 第一项通常指向 AVC/HEVC Sequence Header，与上游 mpegts.js 一致地跳过。
  for (let index = 1; index < count; index += 1) {
    const time = keyframes.times[index];
    const position = keyframes.filepositions[index];
    if (typeof time !== 'number' || typeof position !== 'number') continue;
    times.push(timestampBase + Math.floor(time * 1000));
    filepositions.push(position);
  }
  return times.length > 0 ? { times, filepositions } : null;
}

function hevcType(nalu: Uint8Array): number {
  return nalu.byteLength > 0 ? (nalu[0]! >>> 1) & 63 : -1;
}

function bytesEqual(left: Uint8Array | null, right: Uint8Array): boolean {
  if (!left || left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}
