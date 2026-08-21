/**
 * FLV demuxer.
 *
 * Parses FLV (Flash Video) container format and emits H264/H265 video + AAC audio packets.
 *
 * FLV File Structure:
 *   Header (9 bytes): signature(3) + version(1) + flags(1) + offset(4)
 *   Body: [PreviousTagSize0(4) + Tag...] x N
 *   Tag: TagType(1) + DataSize(3) + Timestamp(3+1) + StreamId(3) + Body(DataSize bytes)
 *
 * VideoTag body:
 *   FrameType(4 bits in upper nibble of byte 0) + CodecID(4 bits in lower nibble)
 *   if CodecID == 7 (AVC/H264) or 12 (HEVC/H265):
 *     AVCPacketType(1) + CompositionTime(3) + payload
 *       AVCPacketType: 0=sequence header, 1=NALU, 2=end-of-sequence
 *   else: raw video packet
 *
 * AudioTag body:
 *   SoundFormat(4 bits upper) + SoundRate(2 bits) + SoundSize(1 bit) + SoundType(1 bit)
 *   if SoundFormat == 10 (AAC):
 *     AACPacketType(1) + payload (type 0 = sequence header, type 1 = raw)
 */

import { DemuxerEmitter, type IDemuxer } from '../IDemuxer';
import { H264NalUnitType, H265NalUnitType, parseAvcNaluHeader, parseHevcNaluHeader } from '../../codec/nalu';
import { parseSps, buildAvcCodecString, buildAvcDescription } from '../../codec/avcConfig';
import { parseHevcSps, buildHevcCodecString, buildHevcDescription } from '../../codec/hevcConfig';
import { parseAdtsHeader, buildAudioSpecificConfig, stripAdtsHeader } from '../../codec/adts';
import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '@shared/media';

// FLV tag types
const TAG_AUDIO = 0x08;
const TAG_VIDEO = 0x09;
const TAG_META = 0x12;

// Video frame types (upper 4 bits of byte 0)
const FRAME_TYPE_KEYFRAME = 1;

// Video codec IDs (lower 4 bits)
const CODEC_ID_AVC = 7;
const CODEC_ID_HEVC = 12;

// Audio sound formats (upper 4 bits of byte 0)
const SOUND_AAC = 10;

// AAC packet types
const AAC_SEQ_HEADER = 0;
const AAC_RAW = 1;

// AVC packet types
const AVC_SEQ_HEADER = 0;
const AVC_NALU = 1;
const AVC_EOS = 2;

interface SequenceHeaderAvc {
  config: VideoConfig;
  // store last parsed sequence header for keyframe detection (already covered by FrameType, but we cache codec)
}

interface SequenceHeaderAac {
  config: AudioConfig;
}

interface InternalState {
  // last sequence headers
  avcSeq?: SequenceHeaderAvc;
  hevcSeq?: SequenceHeaderAvc;
  aacSeq?: SequenceHeaderAac;
  // pending bytes accumulated
  pending: Uint8Array;
  // starting PTS timestamp (FLV has no epoch — anchor on first video tag)
  ptsAnchor: number | null;
  // parsed header?
  hasHeader: boolean;
  // last measured bytes-per-second for PTS recovery if timestamps reset
}

export class FlvDemuxer extends DemuxerEmitter implements IDemuxer {
  readonly type = 'flv' as 'flv';

  private state: InternalState = {
    pending: new Uint8Array(new ArrayBuffer(0)),
    ptsAnchor: null,
    hasHeader: false,
  };

  // demuxer-private working buffer
  private buffer: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(0));

  reset(): void {
    this.buffer = new Uint8Array(new ArrayBuffer(0));
    this.state.avcSeq = undefined;
    this.state.hevcSeq = undefined;
    this.state.aacSeq = undefined;
    this.state.ptsAnchor = null;
    this.state.hasHeader = false;
  }

  feed(bytes: Uint8Array): void {
    // 1) append to internal buffer
    this.buffer = concat(this.buffer, bytes);
    console.log(`[demuxer] feed +${bytes.byteLength} bytes; buffer=${this.buffer.byteLength}`);

    // 2) FLV header (9 bytes) on first call
    if (!this.state.hasHeader) {
      if (this.buffer.length < 9) return;
      // 'F' 'L' 'V' + version(1) + flags(1) + offset(4)
      if (this.buffer[0] !== 0x46 || this.buffer[1] !== 0x4c || this.buffer[2] !== 0x56) {
        console.error('[demuxer] bad FLV signature:', this.buffer[0]?.toString(16), this.buffer[1]?.toString(16), this.buffer[2]?.toString(16));
        this.emitError(new Error('Not an FLV stream'));
        return;
      }
      // skip data offset (after 9 header bytes there is PreviousTagSize0 = 4 bytes)
      const dataOffset = readU32BE(this.buffer, 5);
      console.log(`[demuxer] FLV header ok, dataOffset=${dataOffset}`);
      // Keep header bytes for parser
      this.state.hasHeader = true;
      // Trim to after dataOffset (which points just past header). FLV body begins at dataOffset.
      if (this.buffer.length > dataOffset) {
        this.buffer = this.buffer.subarray(dataOffset);
      } else {
        return;
      }
    }

    // 3) loop tags: PreviousTagSize0(4) + Tag(11-byte header + DataSize body)
    let tagIterCount = 0;
    while (this.buffer.length >= 11 + 4) {
      // previous tag size
      const prevTagSize = readU32BE(this.buffer, 0);
      if (prevTagSize === 0 && this.buffer.length === 4) {
        // stream end
        this.buffer = this.buffer.subarray(4);
        continue;
      }
      // read tag header (offset 4..14 of full FLV tag block: PrevTagSize + TagHeader)
      // Tag header layout (relative to TagHeader start = this.buffer[4]):
      //   this.buffer[4]      : TagType
      //   this.buffer[5..7]   : DataSize (24-bit BE)
      //   this.buffer[8..10]  : Timestamp (24-bit BE)
      //   this.buffer[11]     : TimestampExtended (8-bit)
      //   this.buffer[12..14] : StreamID (24-bit, always 0)
      const tagType = this.buffer[4]!;
      const dataSize = readU24BE(this.buffer, 5);
      const ts = (this.buffer[8]! << 16) | (this.buffer[9]! << 8) | this.buffer[10]!;
      const tsExt = this.buffer[11]!;
      const fullTs = (tsExt << 24) | ts;

      const tagBodyOffset = 4 + 11; // 4 (PrevTagSize) + 11 (TagHeader) = byte offset of body in this.buffer
      const tagTotalLen = tagBodyOffset + dataSize + 4; // body + next PrevTagSize
      if (tagIterCount < 8) {
        console.log(`[demuxer] tag #${tagIterCount}: type=0x${tagType.toString(16)} dataSize=${dataSize} ts=${fullTs} buffered=${this.buffer.length}`);
      }
      if (this.buffer.length < tagTotalLen - 4) {
        // not enough data; need more bytes (subtract 4 because we won't consume the next PrevTagSize yet)
        if (tagIterCount < 8) {
          console.log(`[demuxer] need more bytes: have ${this.buffer.length}, want ${tagTotalLen - 4}`);
        }
        break;
      }

      const body = this.buffer.subarray(tagBodyOffset, tagBodyOffset + dataSize);

      switch (tagType) {
        case TAG_VIDEO:
          this.parseVideoTag(body, fullTs);
          break;
        case TAG_AUDIO:
          this.parseAudioTag(body, fullTs);
          break;
        case TAG_META:
          // ignore metadata for now
          break;
        default:
          console.warn(`[demuxer] unknown tag type 0x${tagType.toString(16)} dataSize=${dataSize}`);
          break;
      }

      // advance to next PrevTagSize
      this.buffer = this.buffer.subarray(tagBodyOffset + dataSize);
      tagIterCount++;
    }
  }

  // ---------- video ----------
  private parseVideoTag(body: Uint8Array, ts: number): void {
    if (body.length < 1) return;
    const b0 = body[0]!;
    const frameType = (b0 >>> 4) & 0x0f;
    const codecId = b0 & 0x0f;
    const isKey = frameType === FRAME_TYPE_KEYFRAME || frameType === 4 /* generated keyframe */ || frameType === 5;
    console.log(`[demuxer] videoTag: frameType=${frameType} codecId=${codecId} bodyLen=${body.length} ts=${ts}`);

    if (codecId === CODEC_ID_AVC) {
      if (body.length < 5) return;
      const avcPacketType = body[1]!;
      const cts = (body[2]! << 16) | (body[3]! << 8) | body[4]!;
      const ctsSigned = cts > 0x7fffff ? cts - 0x1000000 : cts;
      const payload = body.subarray(5);

      if (avcPacketType === AVC_SEQ_HEADER) {
        // payload is AVCDecoderConfigurationRecord (length-prefixed SPS/PPS)
        console.log('[demuxer] AVC sequence header, payload len =', payload.length);
        const seq = this.parseAvcSeqHeader(payload);
        this.state.avcSeq = seq;
        console.log('[demuxer] videoConfig:', seq.config.codec, seq.config.codedWidth + 'x' + seq.config.codedHeight);
        this.emit('videoConfig', seq.config);
        return;
      }
      if (avcPacketType === AVC_EOS) return;
      if (avcPacketType !== AVC_NALU) return;

      // WebCodecs AVC chunks must use the same length-prefixed format as the
      // AVCDecoderConfigurationRecord supplied in VideoDecoderConfig.description.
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
      const firstNal = nalus[0]!;
      const hdr = parseAvcNaluHeader(firstNal[0]!, firstNal[1] ?? 0);
      const isSliceIdr = hdr.nalUnitType === H264NalUnitType.SliceIdr;
      const packet: VideoPacket = {
        type: 'video',
        codec: 'avc',
        isKeyFrame: isKey || isSliceIdr,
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

      if (hevcPacketType === 0 /* HEVC_SEQ_HEADER */) {
        const seq = this.parseHevcSeqHeader(payload);
        this.state.hevcSeq = seq;
        this.emit('videoConfig', seq.config);
        return;
      }
      if (hevcPacketType === 2 /* HEVC_EOS */) return;
      if (hevcPacketType !== 1 /* HEVC_NALU */) return;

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

  // ---------- audio ----------
  private parseAudioTag(body: Uint8Array, ts: number): void {
    if (body.length < 1) return;
    const b0 = body[0]!;
    const soundFormat = (b0 >>> 4) & 0x0f;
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
    // Raw AAC frame usually has ADTS header; some FLV streams omit it.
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
      duration: 1024 * 1000 / (sampleRate || 48000), // AAC LC frame = 1024 samples
      data: toDedicatedArrayBuffer(data),
    };
    this.emit('audioPacket', packet);
  }

  private parseAvcSeqHeader(buf: Uint8Array): SequenceHeaderAvc {
    // AVCDecoderConfigurationRecord: configurationVersion(1) + AVCProfileIndication(1) +
    //   profile_compatibility(1) + AVCLevelIndication(1) + reserved(6)+lengthSizeMinusOne(2) +
    //   reserved(3)+numOfSPS(5) + [sps_len(2) + sps] + numOfPPS(8) + [pps_len(2) + pps]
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
    console.log(`[demuxer] AVC SPS: len=${sps.length} firstBytes=${Array.from(sps.slice(0, 12)).map(b => b.toString(16).padStart(2,'0')).join(' ')}`);
    console.log(`[demuxer] AVC PPS: len=${pps.length} firstBytes=${Array.from(pps.slice(0, 12)).map(b => b.toString(16).padStart(2,'0')).join(' ')}`);
    console.log(`[demuxer] AVC description: ${description.byteLength} bytes, header=${Array.from(new Uint8Array(description).slice(0, 16)).map(b => b.toString(16).padStart(2,'0')).join(' ')}`);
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
    // HEVCDecoderConfigurationRecord: 22 bytes header + [array]*
    // numOfArrays at byte 22
    if (buf.length < 23) throw new Error('HEVC seq header too short');
    const lengthSizeMinusOne = buf[21]! & 0x03;
    const numArrays = buf[22]!;
    let offset = 23;
    let vps: Uint8Array | null = null, sps: Uint8Array | null = null, pps: Uint8Array | null = null;
    for (let i = 0; i < numArrays; i++) {
      if (offset + 3 > buf.length) break;
      const nalType = buf[offset]!;
      const numNalus = buf[offset + 2]!;
      offset += 3;
      for (let j = 0; j < numNalus; j++) {
        if (offset + 2 > buf.length) break;
        const len = (buf[offset]! << 8) | buf[offset + 1]!;
        offset += 2;
        if (offset + len > buf.length) break;
        const nalu = buf.subarray(offset, offset + len);
        if (nalType === 32 && !vps) vps = nalu;
        else if (nalType === 33 && !sps) sps = nalu;
        else if (nalType === 34 && !pps) pps = nalu;
        offset += len;
      }
    }
    if (!vps || !sps || !pps) throw new Error('HEVC seq header malformed: missing VPS/SPS/PPS');
    const spsInfo = parseHevcSps(sps);
    const codec = buildHevcCodecString(spsInfo);
    const description = buildHevcDescription(vps, sps, pps);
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
    // AudioSpecificConfig (2 bytes)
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

// ---------- helpers ----------
function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(a.length + b.length);
  const out = new Uint8Array(buf);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Copy a Uint8Array view into a fresh, dedicated ArrayBuffer (avoids SharedArrayBuffer widening). */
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
    let len = 0;
    if (lengthSize === 4) {
      len = ((buf[offset]! << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>> 0;
    } else if (lengthSize === 2) {
      len = (buf[offset]! << 8) | buf[offset + 1]!;
    } else {
      len = buf[offset]!;
    }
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
    let len = 0;
    if (lengthSize === 4) {
      len = ((buf[i]! << 24) | (buf[i + 1]! << 16) | (buf[i + 2]! << 8) | buf[i + 3]!) >>> 0;
    } else if (lengthSize === 2) {
      len = ((buf[i]! << 8) | buf[i + 1]!) >>> 0;
    } else {
      len = buf[i]!;
    }
    i += lengthSize;
    if (len <= 0 || i + len > buf.length) break;
    nalus.push(buf.subarray(i, i + len));
    i += len;
  }
  return nalus;
}
