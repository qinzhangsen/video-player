/**
 * H265 (HEVC) SPS parsing and codec string construction.
 * Reference: ISO/IEC 23008-2 Section 7.3.2.2 (SPS) + ISO/IEC 14496-15 for codec string format.
 */
// HEVC 除 SPS 外还需要 VPS/PPS；这里同时构造 hvc1 字符串和 HVCC 描述块。

import { BitReader } from './bitReader';

export interface HevcSpsInfo {
  generalProfileSpace: number;
  generalTierFlag: number;
  generalProfileIdc: number;
  generalProfileCompatibilityFlags: number;
  generalConstraintIndicatorFlags: bigint;
  generalLevelIdc: number;
  width: number;
  height: number;
  fps: number;
}

export function parseHevcSps(sps: Uint8Array): HevcSpsInfo {
  if (sps.length < 4) throw new RangeError('parseHevcSps: SPS too short');
  const rbsp = removeEmulationPreventionBytes(sps.subarray(2));
  const br = new BitReader(rbsp.buffer, rbsp.byteOffset, rbsp.byteLength);
  br.readU(4); // sps_video_parameter_set_id
  const maxSubLayersMinus1 = br.readU(3);
  br.readU(1); // sps_temporal_id_nesting_flag

  const generalProfileSpace = br.readU(2);
  const generalTierFlag = br.readU(1);
  const generalProfileIdc = br.readU(5);
  const generalProfileCompatibilityFlags = br.readU(32);
  const constraintHigh = br.readU(24);
  const constraintLow = br.readU(24);
  const generalConstraintIndicatorFlags = (BigInt(constraintHigh) << 24n) | BigInt(constraintLow);
  const generalLevelIdc = br.readU(8);

  const subProfilePresent: number[] = [];
  const subLevelPresent: number[] = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    subProfilePresent.push(br.readU1());
    subLevelPresent.push(br.readU1());
  }
  if (maxSubLayersMinus1 > 0) {
    for (let i = maxSubLayersMinus1; i < 8; i++) br.readU(2);
  }
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (subProfilePresent[i]) br.skip(88);
    if (subLevelPresent[i]) br.skip(8);
  }

  br.readUE(); // sps_seq_parameter_set_id
  const chromaFormatIdc = br.readUE();
  if (chromaFormatIdc === 3) br.skip(1);
  const picWidthInLumaSamples = br.readUE();
  const picHeightInLumaSamples = br.readUE();
  const conformanceWindowFlag = br.readU1();
  let cropLeft = 0, cropRight = 0, cropTop = 0, cropBottom = 0;
  if (conformanceWindowFlag) {
    cropLeft = br.readUE();
    cropRight = br.readUE();
    cropTop = br.readUE();
    cropBottom = br.readUE();
  }
  const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
  const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
  const width = picWidthInLumaSamples - subWidthC * (cropLeft + cropRight);
  const height = picHeightInLumaSamples - subHeightC * (cropTop + cropBottom);

  if (width < 64 || height < 64 || width > 16384 || height > 16384) {
    const sample = Array.from(sps.subarray(0, 48), (byte) => byte.toString(16).padStart(2, '0')).join('');
    throw new RangeError(`parseHevcSps: invalid dimensions ${width}x${height}, sps=${sample}`);
  }
  return {
    generalProfileSpace,
    generalTierFlag,
    generalProfileIdc,
    generalProfileCompatibilityFlags,
    generalConstraintIndicatorFlags,
    generalLevelIdc,
    width,
    height,
    fps: 0,
  };
}

function removeEmulationPreventionBytes(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  let length = 0;
  let zeroCount = 0;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i]!;
    if (zeroCount >= 2 && byte === 0x03 && i + 1 < data.length && data[i + 1]! <= 0x03) {
      zeroCount = 0;
      continue;
    }
    out[length++] = byte;
    zeroCount = byte === 0 ? zeroCount + 1 : 0;
  }
  return out.subarray(0, length);
}

export function buildHevcCodecString(s: HevcSpsInfo): string {
  // RFC 6381 serializes profile compatibility in profile-number bit order,
  // which is the reverse of the SPS bitstream representation.
  const profile = s.generalProfileIdc.toString(10);
  const compat = reverseBits32(s.generalProfileCompatibilityFlags).toString(16);
  const tierLevel = `${s.generalTierFlag ? 'H' : 'L'}${s.generalLevelIdc}`;
  const constraints = formatConstraintBytes(s.generalConstraintIndicatorFlags);
  return constraints
    ? `hvc1.${profile}.${compat}.${tierLevel}.${constraints}`
    : `hvc1.${profile}.${compat}.${tierLevel}`;
}

function reverseBits32(value: number): number {
  let out = 0;
  let input = value >>> 0;
  for (let i = 0; i < 32; i++) {
    out = (out << 1) | (input & 1);
    input >>>= 1;
  }
  return out >>> 0;
}

function formatConstraintBytes(value: bigint): string {
  const bytes: string[] = [];
  for (let shift = 40n; shift >= 0n; shift -= 8n) {
    bytes.push(Number((value >> shift) & 0xffn).toString(16).padStart(2, '0'));
  }
  while (bytes.length > 0 && bytes[bytes.length - 1] === '00') bytes.pop();
  return bytes.join('.');
}

/**
 * Build HEVCDecoderConfigurationRecord for WebCodecs.decoderConfig.description.
 * Spec: ISO/IEC 14496-15 Section 8.3.2.1
 *
 * Simplified: contains only one array of nalus (vps/sps/pps) at array_completeness=1.
 */
export function buildHevcDescription(
  vps: Uint8Array,
  sps: Uint8Array,
  pps: Uint8Array,
  info: HevcSpsInfo,
  lengthSizeMinusOne = 3,
): ArrayBuffer {
  // 22-byte ISO/IEC 14496-15 HEVCDecoderConfigurationRecord header.
  // We mostly leave reserved fields zero — WebCodecs only requires
  // configurationVersion, codec identification, and lengthSizeMinusOne.
  const header = new Uint8Array(22);
  header[0] = 1;
  header[1] = (info.generalProfileSpace << 6) | (info.generalTierFlag << 5) | info.generalProfileIdc;
  const compatibility = info.generalProfileCompatibilityFlags >>> 0;
  header[2] = compatibility >>> 24;
  header[3] = compatibility >>> 16;
  header[4] = compatibility >>> 8;
  header[5] = compatibility;
  let constraints = info.generalConstraintIndicatorFlags;
  for (let i = 11; i >= 6; i--) {
    header[i] = Number(constraints & 0xffn);
    constraints >>= 8n;
  }
  header[12] = info.generalLevelIdc;
  header[13] = 0xf0;
  header[14] = 0xfc;
  header[15] = 0xfc;
  header[16] = 0xf8;
  header[17] = 0xf8;
  header[18] = 0;
  header[19] = 0;
  header[20] = 0;
  header[21] = 0x0c | (lengthSizeMinusOne & 0x03);

  // numOfArrays (1 byte) + 3 arrays (VPS, SPS, PPS)
  const numArrays = 3;
  let arrSize = 1;
  for (const n of [vps, sps, pps]) arrSize += 1 + 2 + 2 + n.length;
  const out = new Uint8Array(header.length + arrSize);
  out.set(header, 0);
  let off = header.length;
  out[off++] = numArrays;
  const arrays: Array<{ type: number; nalu: Uint8Array }> = [
    { type: 32, nalu: vps },
    { type: 33, nalu: sps },
    { type: 34, nalu: pps },
  ];
  for (const a of arrays) {
    out[off++] = 0x80 | a.type; // array_completeness=1 + nal_unit_type
    out[off++] = 0;
    out[off++] = 1; // numNalus=1
    out[off++] = (a.nalu.length >> 8) & 0xff;
    out[off++] = a.nalu.length & 0xff;
    out.set(a.nalu, off);
    off += a.nalu.length;
  }
  return out.buffer;
}
