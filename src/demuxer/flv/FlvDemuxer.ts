/**
 * FLV 解复用器。
 *
 * 解析 FLV（Flash Video）容器格式，并输出 H264/H265 视频和 AAC 音频数据包。
 *
 * FLV 文件结构：
 *   头部（9 字节）：signature(3) + version(1) + flags(1) + offset(4)
 *   主体：[PreviousTagSize0(4) + Tag...] 重复 N 次
 *   标签：TagType(1) + DataSize(3) + Timestamp(3+1) + StreamId(3) + Body(DataSize 字节)
 *
 * VideoTag 主体：
 *   FrameType（字节 0 的高 4 位）+ CodecID（低 4 位）
 *   如果 CodecID == 7（AVC/H264）或 12（HEVC/H265）：
 *     AVCPacketType(1) + CompositionTime(3) + payload
 *       AVCPacketType：0=序列头，1=NALU，2=序列结束
 *   否则为原始视频数据包
 *
 * AudioTag 主体：
 *   SoundFormat（高 4 位）+ SoundRate（2 位）+ SoundSize（1 位）+ SoundType（1 位）
 *   如果 SoundFormat == 10（AAC）：
 *     AACPacketType(1) + payload（type 0 = 序列头，type 1 = 原始数据）
 */

import { DemuxerEmitter, type IDemuxer } from '../IDemuxer';
import { H264NalUnitType, H265NalUnitType, parseAvcNaluHeader, parseHevcNaluHeader } from '../../codec/nalu';
import { parseSps, buildAvcCodecString, buildAvcDescription } from '../../codec/avcConfig';
import { parseHevcSps, buildHevcCodecString, buildHevcDescription } from '../../codec/hevcConfig';
import { parseAdtsHeader, buildAudioSpecificConfig, stripAdtsHeader } from '../../codec/adts';
import { isAnnexB, splitAnnexB } from '../../codec/annexB';
import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '../../shared/media';

// FLV 标签类型
const TAG_AUDIO = 0x08;
const TAG_VIDEO = 0x09;
const TAG_META = 0x12;

// 视频帧类型（字节 0 的高 4 位）
const FRAME_TYPE_KEYFRAME = 1;

// 视频编码 ID（低 4 位）
const CODEC_ID_AVC = 7;
const CODEC_ID_HEVC = 12;

// 音频声音格式（字节 0 的高 4 位）
const SOUND_AAC = 10;
const SOUND_G711_A = 7;
const SOUND_G711_U = 8;

// AAC 数据包类型
const AAC_SEQ_HEADER = 0;
const AAC_RAW = 1;

// AVC 数据包类型
const AVC_SEQ_HEADER = 0;
const AVC_NALU = 1;
const AVC_EOS = 2;

interface SequenceHeaderAvc {
  config: VideoConfig;
  // 保存最近解析的序列头用于关键帧检测（FrameType 已覆盖此信息，但这里同时缓存编码格式）。
}

interface SequenceHeaderAac {
  config: AudioConfig;
}

interface InternalState {
  // 最近的序列头
  avcSeq?: SequenceHeaderAvc;
  hevcSeq?: SequenceHeaderAvc;
  aacSeq?: SequenceHeaderAac;
  /** G.711 没有序列头，记录已发布的配置以避免每个音频 Tag 重复通知。 */
  g711Codec?: 'pcma' | 'pcmu';
  // 累积的待处理字节
  pending: Uint8Array;
  // 起始 PTS 时间戳（FLV 没有纪元，以第一个视频标签为基准）。
  ptsAnchor: number | null;
  // 是否已解析头部？
  hasHeader: boolean;
  // 最近测得的每秒字节数，用于时间戳重置后的 PTS 恢复
}

export interface FlvDemuxerOptions {
  /**
   * 只解析音频 Tag。MSE 混合模式使用该选项，避免为仅用于时钟基准的视频 Tag
   * 解析 SPS/NALU 并复制完整视频负载。
   */
  audioOnly?: boolean;
  /** 观察视频时间戳，用于把 FLV 音频 PTS 映射到 MSE 的 currentTime 时间轴。 */
  onVideoTimestamp?: (timestamp: { dts: number; pts: number }) => void;
}

export class FlvDemuxer extends DemuxerEmitter implements IDemuxer {
  readonly type = 'flv' as const;

  private state: InternalState = {
    pending: new Uint8Array(new ArrayBuffer(0)),
    ptsAnchor: null,
    hasHeader: false,
  };

  // 解复用器内部工作缓冲区
  private buffer: Uint8Array = new Uint8Array(new ArrayBuffer(0));
  private readonly audioOnly: boolean;
  private readonly onVideoTimestamp?: FlvDemuxerOptions['onVideoTimestamp'];

  constructor(options: FlvDemuxerOptions = {}) {
    super();
    this.audioOnly = options.audioOnly ?? false;
    this.onVideoTimestamp = options.onVideoTimestamp;
  }

  reset(): void {
    this.buffer = new Uint8Array(new ArrayBuffer(0));
    this.state.avcSeq = undefined;
    this.state.hevcSeq = undefined;
    this.state.aacSeq = undefined;
    this.state.g711Codec = undefined;
    this.state.ptsAnchor = null;
    this.state.hasHeader = false;
  }

  feed(bytes: Uint8Array): void {
    // 网络分片不保证与 FLV tag 边界一致，因此先追加到缓冲区，再循环解析完整 tag。
    // 1）追加到内部缓冲区
    this.buffer = concat(this.buffer, bytes);
    // 2）首次调用时处理 FLV 头部（9 字节）
    if (!this.state.hasHeader) {
      if (this.buffer.length < 9) return;
      // 'F' 'L' 'V' + 版本（1）+ 标志（1）+ 偏移（4）
      if (this.buffer[0] !== 0x46 || this.buffer[1] !== 0x4c || this.buffer[2] !== 0x56) {
        console.error('[demuxer] bad FLV signature:', this.buffer[0]?.toString(16), this.buffer[1]?.toString(16), this.buffer[2]?.toString(16));
        this.emitError(new Error('Not an FLV stream'));
        return;
      }
      // 跳过数据偏移（9 字节头部之后是 4 字节的 PreviousTagSize0）
      const dataOffset = readU32BE(this.buffer, 5);
      if (dataOffset < 9) {
        this.emitError(new Error(`Invalid FLV data offset: ${dataOffset}`));
        return;
      }
      // 扩展 FLV Header 可能大于 9 字节，必须等完整 Header 到达后再切换解析状态。
      if (this.buffer.length < dataOffset) return;
      // 保留头部信息供解析器使用
      this.state.hasHeader = true;
      // 即使分片恰好结束于 Header，也必须先消费 Header，下一包才能从 PreviousTagSize0 开始。
      this.buffer = this.buffer.subarray(dataOffset);
      if (this.buffer.length === 0) return;
    }

    // 3）循环处理标签：PreviousTagSize0（4 字节）+ Tag（11 字节头部 + DataSize 字节主体）
    while (this.buffer.length >= 11 + 4) {
      // 前一个标签的大小
      const prevTagSize = readU32BE(this.buffer, 0);
      if (prevTagSize === 0 && this.buffer.length === 4) {
        // 流结束
        this.buffer = this.buffer.subarray(4);
        continue;
      }
      // 读取标签头部（完整 FLV 标签块的偏移 4..14：PrevTagSize + TagHeader）。
      // 标签头部布局（相对于 TagHeader 起点 this.buffer[4]）：
      //   this.buffer[4]      ：TagType
      //   this.buffer[5..7]   ：DataSize（24 位大端序）
      //   this.buffer[8..10]  ：Timestamp（24 位大端序）
      //   this.buffer[11]     ：TimestampExtended（8 位）
      //   this.buffer[12..14] ：StreamID（24 位，始终为 0）
      const tagType = this.buffer[4]!;
      const dataSize = readU24BE(this.buffer, 5);
      const ts = (this.buffer[8]! << 16) | (this.buffer[9]! << 8) | this.buffer[10]!;
      const tsExt = this.buffer[11]!;
      // 避免位运算把最高位设为 1 的 32 位时间戳转换成负数。
      const fullTs = tsExt * 0x1000000 + ts;

      const tagBodyOffset = 4 + 11; // 4（PrevTagSize）+ 11（TagHeader）= 主体在缓冲区中的字节偏移
      const tagTotalLen = tagBodyOffset + dataSize + 4; // 主体 + 下一个 PrevTagSize
      if (this.buffer.length < tagTotalLen - 4) {
        // 数据不足，需要等待更多字节（减 4 是因为暂时不消费下一个 PrevTagSize）。
        break;
      }

      const body = this.buffer.subarray(tagBodyOffset, tagBodyOffset + dataSize);

      switch (tagType) {
        case TAG_VIDEO:
          if (this.audioOnly) {
            this.observeVideoTimestamp(body, fullTs);
          } else {
            this.parseVideoTag(body, fullTs);
          }
          break;
        case TAG_AUDIO:
          this.parseAudioTag(body, fullTs);
          break;
        case TAG_META:
          // 暂时忽略元数据
          break;
        default:
          console.warn(`[demuxer] unknown tag type 0x${tagType.toString(16)} dataSize=${dataSize}`);
          break;
      }

      // 移动到下一个 PrevTagSize
      this.buffer = this.buffer.subarray(tagBodyOffset + dataSize);
    }
  }

  // ---------- 视频 ----------
  private observeVideoTimestamp(body: Uint8Array, dts: number): void {
    if (!this.onVideoTimestamp || body.length < 1) return;
    const codecId = body[0]! & 0x0f;
    let pts = dts;
    if ((codecId === CODEC_ID_AVC || codecId === CODEC_ID_HEVC) && body.length >= 5) {
      // 序列头不进入 MP4 媒体时间轴；只用真实 NALU 包建立与 MSE 相同的 DTS 基准。
      if (body[1] !== AVC_NALU) return;
      const cts = (body[2]! << 16) | (body[3]! << 8) | body[4]!;
      pts += cts > 0x7fffff ? cts - 0x1000000 : cts;
    }
    this.onVideoTimestamp({ dts, pts });
  }

  private parseVideoTag(body: Uint8Array, ts: number): void {
    if (body.length < 1) return;
    const b0 = body[0]!;
    const frameType = (b0 >>> 4) & 0x0f;
    const codecId = b0 & 0x0f;
    const isKey = frameType === FRAME_TYPE_KEYFRAME || frameType === 4 /* 生成的关键帧 */ || frameType === 5;
    if (codecId === CODEC_ID_AVC) {
      if (body.length < 5) return;
      const avcPacketType = body[1]!;
      const cts = (body[2]! << 16) | (body[3]! << 8) | body[4]!;
      const ctsSigned = cts > 0x7fffff ? cts - 0x1000000 : cts;
      const payload = body.subarray(5);

      if (avcPacketType === AVC_SEQ_HEADER) {
        // payload 是 AVCDecoderConfigurationRecord（带长度前缀的 SPS/PPS）
        const seq = this.parseAvcSeqHeader(payload);
        this.state.avcSeq = seq;
        this.emit('videoConfig', seq.config);
        return;
      }
      if (avcPacketType === AVC_EOS) return;
      if (avcPacketType !== AVC_NALU) return;

      // WebCodecs 的 AVC 数据块必须使用与 VideoDecoderConfig.description 中
      // AVCDecoderConfigurationRecord 相同的长度前缀格式。
      const lengthSize = (this.state.avcSeq?.config.lengthSizeMinusOne ?? 3) + 1;
      const nalus = splitLengthPrefixed(payload, lengthSize as 1 | 2 | 4);
      if (nalus.length === 0 || !isCompleteLengthPrefixed(payload, lengthSize as 1 | 2 | 4)) {
        console.warn('[demuxer] invalid AVC NALU payload', {
          payloadLength: payload.length,
          lengthSize,
          firstBytes: Array.from(payload.slice(0, 8)),
        });
        return;
      }
      const hasIdr = nalus.some((nalu) =>
        nalu.length > 0 && parseAvcNaluHeader(nalu[0]!, nalu[1] ?? 0).nalUnitType === H264NalUnitType.SliceIdr,
      );
      const packet: VideoPacket = {
        type: 'video',
        codec: 'avc',
        isKeyFrame: isKey || hasIdr,
        pts: ts + ctsSigned,
        dts: ts,
        duration: 0,
        data: toDedicatedArrayBuffer(payload),
      };
      this.emit('videoPacket', packet);
    } else if (codecId === CODEC_ID_HEVC) {
      if (body.length < 5) return;
      const hevcPacketType = body[1]!;
      const cts = (body[2]! << 16) | (body[3]! << 8) | body[4]!;
      const ctsSigned = cts > 0x7fffff ? cts - 0x1000000 : cts;
      const payload = body.subarray(5);

      if (hevcPacketType === 0 /* HEVC 序列头 */) {
        const seq = this.parseHevcSeqHeader(payload);
        this.state.hevcSeq = seq;
        this.emit('videoConfig', seq.config);
        return;
      }
      if (hevcPacketType === 2 /* HEVC 序列结束 */) return;
      if (hevcPacketType !== 1 /* HEVC NALU */) return;

      const lengthSize = (this.state.hevcSeq?.config.lengthSizeMinusOne ?? 3) + 1;
      const nalus = splitLengthPrefixed(payload, lengthSize as 1 | 2 | 4);
      if (nalus.length === 0 || !isCompleteLengthPrefixed(payload, lengthSize as 1 | 2 | 4)) return;
      const firstNal = nalus[0]!;
      if (firstNal.length < 2) return;
      const hdr = parseHevcNaluHeader(firstNal[0]!, firstNal[1]!);
      const isHevcIdr = [
        H265NalUnitType.IdrWRadl,
        H265NalUnitType.IdrNLp,
        H265NalUnitType.BlaWLp,
        H265NalUnitType.BlaWRadl,
        H265NalUnitType.BlaNLp,
        H265NalUnitType.CraNut,
      ].includes(hdr.nalUnitType);
      const packet: VideoPacket = {
        type: 'video',
        codec: 'hevc',
        isKeyFrame: isKey || isHevcIdr,
        pts: ts + ctsSigned,
        dts: ts,
        duration: 0,
        data: toDedicatedArrayBuffer(payload),
      };
      this.emit('videoPacket', packet);
    }
  }

  // ---------- 音频 ----------
  private parseAudioTag(body: Uint8Array, ts: number): void {
    if (body.length < 1) return;
    const b0 = body[0]!;
    const soundFormat = (b0 >>> 4) & 0x0f;
    if (soundFormat === SOUND_G711_A || soundFormat === SOUND_G711_U) {
      if (body.length < 2) return;
      const codec = soundFormat === SOUND_G711_A ? 'pcma' : 'pcmu';
      if (this.state.g711Codec !== codec) {
        this.state.g711Codec = codec;
        this.emit('audioConfig', {
          codec,
          // FLV 的两位 SoundRate 字段不能准确表达 8 kHz；G.711 固定按 8 kHz 单声道解释。
          sampleRate: 8000,
          numberOfChannels: 1,
        });
      }
      const payload = body.subarray(1);
      const packet: AudioPacket = {
        type: 'audio',
        isKeyFrame: false,
        pts: ts,
        dts: ts,
        duration: payload.length * 1000 / 8000,
        data: toDedicatedArrayBuffer(payload),
      };
      this.emit('audioPacket', packet);
      return;
    }
    if (soundFormat !== SOUND_AAC) return;
    if (body.length < 2) return;
    const aacPacketType = body[1]!;
    const payload = body.subarray(2);

    if (aacPacketType === AAC_SEQ_HEADER) {
      const seq = this.parseAacSeqHeader(payload);
      this.state.aacSeq = seq;
      this.emit('audioConfig', seq.config);
      return;
    }
    if (aacPacketType !== AAC_RAW) return;
    // 原始 AAC 帧通常带有 ADTS 头部，但部分 FLV 流会省略它。
    const adts = parseAdtsHeader(payload);
    let data = payload;
    let sampleRate = 0;
    if (adts) {
      data = stripAdtsHeader(payload);
      sampleRate = adts.sampleRate;
    } else if (this.state.aacSeq) {
      sampleRate = this.state.aacSeq.config.sampleRate;
    }
    const packet: AudioPacket = {
      type: 'audio',
      isKeyFrame: false,
      pts: ts,
      dts: ts,
        duration: 1024 * 1000 / (sampleRate || 48000), // AAC LC 帧 = 1024 个采样
      data: toDedicatedArrayBuffer(data),
    };
    this.emit('audioPacket', packet);
  }

  private parseAvcSeqHeader(buf: Uint8Array): SequenceHeaderAvc {
    // AVCDecoderConfigurationRecord：configurationVersion（1）+ AVCProfileIndication（1）+
    //   profile_compatibility（1）+ AVCLevelIndication（1）+ 保留位（6）+ lengthSizeMinusOne（2）+
    //   保留位（3）+ numOfSPS（5）+ [sps_len（2）+ sps] + numOfPPS（8）+ [pps_len（2）+ pps]
    if (buf.length < 10) throw new Error('AVC seq header too short');
    const lengthSizeMinusOne = buf[4]! & 0x03;
    const numSps = buf[5]! & 0x1f;
    let offset = 6;
    let sps: Uint8Array | null = null;
    for (let i = 0; i < numSps; i++) {
      if (offset + 2 > buf.length) break;
      const len = (buf[offset]! << 8) | buf[offset + 1]!;
      offset += 2;
      if (offset + len > buf.length) break;
      const nalu = buf.subarray(offset, offset + len);
      if (sps === null) sps = nalu;
      offset += len;
    }
    if (offset + 1 > buf.length || sps === null) throw new Error('AVC seq header malformed: no SPS');
    const numPps = buf[offset]!;
    offset += 1;
    let pps: Uint8Array | null = null;
    for (let i = 0; i < numPps; i++) {
      if (offset + 2 > buf.length) break;
      const len = (buf[offset]! << 8) | buf[offset + 1]!;
      offset += 2;
      if (offset + len > buf.length) break;
      const nalu = buf.subarray(offset, offset + len);
      if (pps === null) pps = nalu;
      offset += len;
    }
    if (!pps) throw new Error('AVC seq header malformed: no PPS');
    const spsInfo = parseSps(sps);
    const codec = buildAvcCodecString(spsInfo);
    const description = buildAvcDescription(sps, pps);
    const config: VideoConfig = {
      codec,
      description,
      codedWidth: spsInfo.width,
      codedHeight: spsInfo.height,
      lengthSizeMinusOne: lengthSizeMinusOne,
    };
    return { config };
  }

  private parseHevcSeqHeader(buf: Uint8Array): SequenceHeaderAvc {
    // 部分 RTSP 转 FLV 网关会将 Annex-B 格式的 VPS/SPS/PPS 直接放入序列标签。
    const annexBNalus = splitAnnexB(buf);
    if (isAnnexB(buf) && annexBNalus.length > 0) {
      return this.buildHevcSequence(annexBNalus, 3);
    }

    // HEVCDecoderConfigurationRecord：22 字节头部 + [array]*。
    if (buf.length < 23) throw new Error('HEVC seq header too short');
    const lengthSizeMinusOne = buf[21]! & 0x03;
    const numArrays = buf[22]!;
    let offset = 23;
    let vps: Uint8Array | null = null, sps: Uint8Array | null = null, pps: Uint8Array | null = null;
    for (let i = 0; i < numArrays; i++) {
      if (offset + 3 > buf.length) throw new Error('HEVC seq header malformed: truncated array header');
      const nalType = buf[offset]! & 0x3f;
      const numNalus = (buf[offset + 1]! << 8) | buf[offset + 2]!;
      offset += 3;
      for (let j = 0; j < numNalus; j++) {
        if (offset + 2 > buf.length) throw new Error('HEVC seq header malformed: truncated NALU length');
        const len = (buf[offset]! << 8) | buf[offset + 1]!;
        offset += 2;
        if (offset + len > buf.length) throw new Error('HEVC seq header malformed: truncated NALU');
        const nalu = buf.subarray(offset, offset + len);
        if (nalType === 32 && !vps) vps = nalu;
        else if (nalType === 33 && !sps) sps = nalu;
        else if (nalType === 34 && !pps) pps = nalu;
        offset += len;
      }
    }
    return this.buildHevcSequence([vps, sps, pps], lengthSizeMinusOne);
  }

  private buildHevcSequence(
    nalus: Array<Uint8Array | null>,
    lengthSizeMinusOne: number,
  ): SequenceHeaderAvc {
    let vps: Uint8Array | null = null;
    let sps: Uint8Array | null = null;
    let pps: Uint8Array | null = null;
    for (const nalu of nalus) {
      if (!nalu || nalu.length < 2) continue;
      const nalType = (nalu[0]! >>> 1) & 0x3f;
      if (nalType === 32 && !vps) vps = nalu;
      else if (nalType === 33 && !sps) sps = nalu;
      else if (nalType === 34 && !pps) pps = nalu;
    }
    if (!vps || !sps || !pps) throw new Error('HEVC seq header malformed: missing VPS/SPS/PPS');
    const spsInfo = parseHevcSps(sps);
    const codec = buildHevcCodecString(spsInfo);
    const description = buildHevcDescription(vps, sps, pps, spsInfo, lengthSizeMinusOne);
    const config: VideoConfig = {
      codec,
      description,
      codedWidth: spsInfo.width,
      codedHeight: spsInfo.height,
      lengthSizeMinusOne,
    };
    return { config };
  }

  private parseAacSeqHeader(buf: Uint8Array): SequenceHeaderAac {
    // AudioSpecificConfig（2 字节）
    if (buf.length < 2) throw new Error('AAC seq header too short');
    const aot = (buf[0]! >>> 3) & 0x1f;
    const sampleRateIdx = ((buf[0]! & 0x07) << 1) | ((buf[1]! >>> 7) & 0x01);
    const channels = (buf[1]! >>> 3) & 0x0f;
    const sampleRateMap: Record<number, number> = {
      0: 96000, 1: 88200, 2: 64000, 3: 48000,
      4: 44100, 5: 32000, 6: 24000, 7: 22050,
      8: 16000, 9: 12000, 10: 11025, 11: 8000,
      12: 7350, 13: 0, 14: 0, 15: 0,
    };
    const sampleRate = sampleRateMap[sampleRateIdx] ?? 0;
    if (!sampleRate) throw new Error(`AAC invalid sample rate idx: ${sampleRateIdx}`);
    const config: AudioConfig = {
      codec: 'aac',
      sampleRate,
      numberOfChannels: channels,
      description: buildAudioSpecificConfig(aot, sampleRate, channels),
    };
    return { config };
  }

  private emitError(e: Error): void {
    this.emit('error', e);
  }
}

// ---------- 辅助函数 ----------
function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const buf = new ArrayBuffer(a.length + b.length);
  const out = new Uint8Array(buf);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** 将 Uint8Array 视图复制到独立的新 ArrayBuffer（避免 SharedArrayBuffer 类型放宽）。 */
function toDedicatedArrayBuffer(src: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(src.length);
  out.set(src);
  return out.buffer;
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset]! << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>> 0;
}

function readU24BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset]! << 16) | (buf[offset + 1]! << 8) | buf[offset + 2]!) >>> 0;
}

function isCompleteLengthPrefixed(buf: Uint8Array, lengthSize: 1 | 2 | 4): boolean {
  let offset = 0;
  while (offset + lengthSize <= buf.length) {
    const len = lengthSize === 4
      ? ((buf[offset]! << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>> 0
      : lengthSize === 2
        ? (buf[offset]! << 8) | buf[offset + 1]!
        : buf[offset]!;
    offset += lengthSize;
    if (len <= 0 || offset + len > buf.length) return false;
    offset += len;
  }
  return offset === buf.length;
}

function splitLengthPrefixed(buf: Uint8Array, lengthSize: 1 | 2 | 4): Uint8Array[] {
  const nalus: Uint8Array[] = [];
  let i = 0;
  while (i + lengthSize <= buf.length) {
    const len = lengthSize === 4
      ? ((buf[i]! << 24) | (buf[i + 1]! << 16) | (buf[i + 2]! << 8) | buf[i + 3]!) >>> 0
      : lengthSize === 2
        ? ((buf[i]! << 8) | buf[i + 1]!) >>> 0
        : buf[i]!;
    i += lengthSize;
    if (len <= 0 || i + len > buf.length) break;
    nalus.push(buf.subarray(i, i + len));
    i += len;
  }
  return nalus;
}
