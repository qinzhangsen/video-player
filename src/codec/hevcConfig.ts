/**
 * H265 (HEVC) SPS parsing and codec string construction.
 * Reference: ISO/IEC 23008-2 Section 7.3.2.2 (SPS) + ISO/IEC 14496-15 for codec string format.
 */

import { BitReader } from './bitReader';

export interface HevcSpsInfo {
  generalProfileSpace: number;
  generalTierFlag: number;
  generalProfileIdc: number;
  generalProfileCompatibilityFlags: number; // 32-bit
  generalConstraintIndicatorFlags: number;   // 48-bit
  generalLevelIdc: number;
  width: number;
  height: number;
  fps: number;
}

export function parseHevcSps(sps: Uint8Array): HevcSpsInfo {
  if (sps.length < 4) throw new RangeError('parseHevcSps: SPS too short');
  // After NAL header (2 bytes): vps_video_parameter_set_id(4) + sps_max_sub_layers_minus1(3) + sps_temporal_id_nesting_flag(1)
  const br = new BitReader(sps.buffer, sps.byteOffset + 2, sps.length - 2);
  br.readU(4); // vps_video_parameter_set_id
  const maxSubLayersMinus1 = br.readU(3);
  br.readU(1); // sps_temporal_id_nesting_flag
  // profile_tier_level(...)
  const generalProfileSpace = br.readU(2);
  const generalTierFlag = br.readU(1);
  const generalProfileIdc = br.readU(5);
  const generalProfileCompatibilityFlags = br.readU(32);
  br.skip(48); // constraint indicator flags (6 bytes)
  const generalLevelIdc = br.readU(8);
  // sub_layer_profile_present_flag / level_present_flag for sub-layers
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    const subProfilePresent = br.readU1();
    const subLevelPresent = br.readU1();
    if (i === 0 && (subProfilePresent || subLevelPresent)) {
      // reserved bits and sub-layer data not needed for codec string
    }
  }
  if (maxSubLayersMinus1 > 0) {
    for (let i = maxSubLayersMinus1; i < 8; i++) br.readU(2); // reserved_zero_2bits
  }
  br.readUE(); // sps_seq_parameter_set_id
  const chromaFormatIdc = br.readUE();
  if (chromaFormatIdc === 3) br.skip(1); // separate_colour_plane_flag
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

  return {
    generalProfileSpace,
    generalTierFlag,
    generalProfileIdc,
    generalProfileCompatibilityFlags,
    generalConstraintIndicatorFlags: 0, // not strictly required for codec string; reserved zero
    generalLevelIdc,
    width,
    height,
    fps: 0,
  };
}

export function buildHevcCodecString(s: HevcSpsInfo): string {
  // ISO/IEC 14496-15 Section 8.3.1.1: hvc1.PROFILE.PROFILECOMPAT.LEVEL.CONSTRAINTS
  // Where CONSTRAINTS is 6-byte (48-bit) hex.
  // NOTE: WebCodecs requires the codec string to be lowercase ("hvc1.…", not "HVC1.…").
  const profile = `${s.generalProfileSpace}${s.generalTierFlag}${s.generalProfileIdc.toString(16).padStart(2, '0')}`;
  const compat = (s.generalProfileCompatibilityFlags >>> 0).toString(16).padStart(8, '0');
  const level = s.generalLevelIdc.toString(16).padStart(2, '0');
  const constraints = (BigInt(s.generalConstraintIndicatorFlags >>> 0)).toString(16).padStart(12, '0');
  return `hvc1.${profile}.${compat}.${level}.${constraints}`;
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
): ArrayBuffer {
  // 22-byte ISO/IEC 14496-15 HEVCDecoderConfigurationRecord header.
  // We mostly leave reserved fields zero — WebCodecs only requires
  // configurationVersion, codec identification, and lengthSizeMinusOne.
  const header = new Uint8Array(22);
  header[0] = 1; // configurationVersion
  header[1] = (0 << 6) | (0 << 5) | 0; // profile_space(2) + tier_flag(1) + profile_idc(5)
  header[12] = 0; // general_level_idc
  header[13] = 0xf0;
  header[14] = 0xfc;
  header[15] = 0xfc;
  header[16] = 0xf8;
  header[17] = 0xf8;
  // avgFrameRate (bytes 18..19) = 0
  header[20] = 0x0f; // constantFrameRate=0, numTemporalLayers=0, temporalIdNested=1, lengthSizeMinusOne high bits
  header[21] = 3;    // lengthSizeMinusOne = 3 (length 4 bytes)

  // numOfArrays (1 byte) + 3 arrays (VPS, SPS, PPS)
  const numArrays = 3;
  let arrSize = 1 + numArrays;
  for (const n of [vps, sps, pps]) arrSize += 2 + 1 + 2 + n.length;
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
    out[off++] = a.type;
    out[off++] = 0x80; // array_completeness=1 + reserved
    out[off++] = 0;
    out[off++] = 1; // numNalus=1
    out[off++] = (a.nalu.length >> 8) & 0xff;
    out[off++] = a.nalu.length & 0xff;
    out.set(a.nalu, off);
    off += a.nalu.length;
  }
  return out.buffer;
}