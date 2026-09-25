/**
 * 解析 H265（HEVC）SPS 并构造 codec 字符串。
 * 参考标准：ISO/IEC 23008-2 第 7.3.2.2 节（SPS）及 ISO/IEC 14496-15 codec 字符串格式。
 */
// HEVC 除 SPS 外还需要 VPS/PPS；这里同时构造 hvc1 字符串和 HVCC 描述块。

import { BitReader } from './BitReader.js';

export interface HevcSpsInfo {
  generalProfileSpace: number;
  generalTierFlag: number;
  generalProfileIdc: number;
  generalProfileCompatibilityFlags: number;
  generalConstraintIndicatorFlags: bigint;
  generalLevelIdc: number;
  width: number;
  height: number;
  presentWidth: number;
  fps: number;
  fpsFixed: boolean;
  fpsNumerator: number;
  fpsDenominator: number;
  profile: string;
  level: string;
  bitDepth: number;
  refFrames: number;
  chromaFormatIdc: number;
  chromaFormat: string;
  sarNum: number;
  sarDen: number;
}

export function parseHevcSps(sps: Uint8Array): HevcSpsInfo {
  if (sps.length < 4) throw new RangeError('parseHevcSps: SPS too short');
  const rbsp = removeEmulationPreventionBytes(sps.subarray(2));
  const br = new BitReader(rbsp.buffer, rbsp.byteOffset, rbsp.byteLength);
  br.readU(4); // SPS 视频参数集 ID（sps_video_parameter_set_id）
  const maxSubLayersMinus1 = br.readU(3);
  br.readU(1); // SPS 时间层嵌套标志（sps_temporal_id_nesting_flag）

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

  br.readUE(); // SPS 序列参数集 ID（sps_seq_parameter_set_id）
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

  const bitDepth = br.readUE() + 8;
  br.readUE(); // bit_depth_chroma_minus8
  const log2MaxPicOrderCntLsbMinus4 = br.readUE();
  const subLayerOrderingInfoPresent = br.readU1() === 1;
  let refFrames = 1;
  for (let index = subLayerOrderingInfoPresent ? 0 : maxSubLayersMinus1;
    index <= maxSubLayersMinus1; index += 1) {
    const maxDecPicBuffering = br.readUE() + 1;
    refFrames = Math.max(refFrames, maxDecPicBuffering);
    br.readUE(); // sps_max_num_reorder_pics
    br.readUE(); // sps_max_latency_increase_plus1
  }
  br.readUE(); // log2_min_luma_coding_block_size_minus3
  br.readUE(); // log2_diff_max_min_luma_coding_block_size
  br.readUE(); // log2_min_luma_transform_block_size_minus2
  br.readUE(); // log2_diff_max_min_luma_transform_block_size
  br.readUE(); // max_transform_hierarchy_depth_inter
  br.readUE(); // max_transform_hierarchy_depth_intra
  if (br.readU1()) {
    const scalingListDataPresent = br.readU1();
    if (scalingListDataPresent) skipScalingListData(br);
  }
  br.skip(2); // amp_enabled_flag + sample_adaptive_offset_enabled_flag
  if (br.readU1()) {
    br.skip(4 + 4); // pcm_sample_bit_depth_luma/chroma_minus1
    br.readUE();
    br.readUE();
    br.skip(1);
  }
  const shortTermRefPicSets = br.readUE();
  skipShortTermRefPicSets(br, shortTermRefPicSets);
  if (br.readU1()) {
    const longTermCount = br.readUE();
    for (let index = 0; index < longTermCount; index += 1) {
      br.skip(log2MaxPicOrderCntLsbMinus4 + 4);
      br.skip(1);
    }
  }
  br.skip(2); // sps_temporal_mvp_enabled_flag + strong_intra_smoothing_enabled_flag

  let sarNum = 1;
  let sarDen = 1;
  let fps = 0;
  let fpsFixed = false;
  let fpsNumerator = 0;
  let fpsDenominator = 0;
  try {
    const vuiPresent = br.readU1();
    if (vuiPresent) {
      if (br.readU1()) {
        const aspectRatioIdc = br.readU(8);
        const sarTable: Array<[number, number]> = [
          [1, 1], [12, 11], [10, 11], [16, 11], [40, 33], [24, 11], [20, 11], [32, 11],
          [80, 33], [18, 11], [15, 11], [64, 33], [160, 99], [4, 3], [3, 2], [2, 1],
        ];
        if (aspectRatioIdc === 255) {
          sarNum = br.readU(16);
          sarDen = br.readU(16);
        } else if (aspectRatioIdc > 0 && aspectRatioIdc <= sarTable.length) {
          [sarNum, sarDen] = sarTable[aspectRatioIdc - 1]!;
        }
      }
      if (br.readU1()) br.skip(1); // overscan_info_present_flag
      if (br.readU1()) {
        br.skip(4); // video_format + video_full_range_flag
        if (br.readU1()) br.skip(24);
      }
      if (br.readU1()) {
        br.readUE();
        br.readUE();
      }
      br.skip(3); // neutral_chroma_indication + field_seq + frame_field_info_present
      if (br.readU1()) {
        br.readUE();
        br.readUE();
        br.readUE();
        br.readUE();
      }
      if (br.readU1()) {
        const numUnitsInTick = br.readU(32);
        const timeScale = br.readU(32);
        fpsNumerator = timeScale;
        fpsDenominator = numUnitsInTick;
        if (timeScale > 0 && numUnitsInTick > 0) fps = timeScale / numUnitsInTick;
        if (br.readU1()) br.readUE(); // vui_num_ticks_poc_diff_one_minus1
        // HRD 后续字段不影响这里需要发布的显示元数据；不再继续读取可避免
        // 非标准摄像头 HRD 破坏已经成功得到的 SAR/FPS。
        fpsFixed = fps > 0;
      }
    }
  } catch {
    // VUI 可选且设备实现质量差异较大；核心 SPS 信息仍然有效。
  }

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
    presentWidth: Math.ceil(width * sarNum / sarDen),
    fps,
    fpsFixed,
    fpsNumerator,
    fpsDenominator,
    profile: hevcProfileName(generalProfileIdc),
    level: (generalLevelIdc / 30).toFixed(1),
    bitDepth,
    refFrames,
    chromaFormatIdc,
    chromaFormat: chromaFormatName(chromaFormatIdc),
    sarNum,
    sarDen,
  };
}

function skipScalingListData(br: BitReader): void {
  for (let sizeId = 0; sizeId < 4; sizeId += 1) {
    const matrixCount = sizeId === 3 ? 2 : 6;
    for (let matrixId = 0; matrixId < matrixCount; matrixId += 1) {
      if (br.readU1() === 0) {
        br.readUE();
      } else {
        const coefficientCount = Math.min(64, 1 << (4 + (sizeId << 1)));
        if (sizeId > 1) br.readSE();
        for (let index = 0; index < coefficientCount; index += 1) br.readSE();
      }
    }
  }
}

function skipShortTermRefPicSets(br: BitReader, count: number): void {
  const deltaPocs: number[] = [];
  for (let setIndex = 0; setIndex < count; setIndex += 1) {
    const predicted = setIndex !== 0 && br.readU1() === 1;
    if (predicted) {
      br.skip(1); // delta_rps_sign
      br.readUE(); // abs_delta_rps_minus1
      const referenceDeltaPocs = deltaPocs[setIndex - 1] ?? 0;
      let currentDeltaPocs = 0;
      for (let index = 0; index <= referenceDeltaPocs; index += 1) {
        const usedByCurrent = br.readU1() === 1;
        const useDelta = usedByCurrent || br.readU1() === 1;
        if (useDelta) currentDeltaPocs += 1;
      }
      deltaPocs.push(currentDeltaPocs);
    } else {
      const negative = br.readUE();
      const positive = br.readUE();
      for (let index = 0; index < negative; index += 1) {
        br.readUE();
        br.skip(1);
      }
      for (let index = 0; index < positive; index += 1) {
        br.readUE();
        br.skip(1);
      }
      deltaPocs.push(negative + positive);
    }
  }
}

function hevcProfileName(profileIdc: number): string {
  switch (profileIdc) {
    case 1: return 'Main';
    case 2: return 'Main10';
    case 3: return 'MainSP';
    case 4: return 'Rext';
    case 9: return 'SCC';
    default: return 'Unknown';
  }
}

function chromaFormatName(chromaFormatIdc: number): string {
  switch (chromaFormatIdc) {
    case 0: return '4:0:0';
    case 1: return '4:2:0';
    case 2: return '4:2:2';
    case 3: return '4:4:4';
    default: return 'Unknown';
  }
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
  // RFC 6381 按 profile 编号的位顺序序列化 profile 兼容性，
  // 这与 SPS 比特流中的表示顺序相反。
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
 * 为 WebCodecs.decoderConfig.description 构造 HEVCDecoderConfigurationRecord。
 * 规范：ISO/IEC 14496-15 第 8.3.2.1 节。
 *
 * 简化实现：仅包含一个 NALU 数组（VPS/SPS/PPS），array_completeness=1。
 */
export function buildHevcDescription(
  vps: Uint8Array,
  sps: Uint8Array,
  pps: Uint8Array,
  info: HevcSpsInfo,
  lengthSizeMinusOne = 3,
): ArrayBuffer {
  // ISO/IEC 14496-15 HEVCDecoderConfigurationRecord 的 22 字节头部。
  // 保留字段大多置零；WebCodecs 只要求 configurationVersion、codec 标识和 lengthSizeMinusOne。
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

  // numOfArrays（1 字节）+ 3 个数组（VPS、SPS、PPS）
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
