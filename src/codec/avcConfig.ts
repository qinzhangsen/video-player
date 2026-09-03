/**
 * H264 SPS parsing and codec string construction.
 * Used to derive WebCodecs codec string ("avc1.PPCCLL") from raw SPS NALU.
 *
 * Reference: ISO/IEC 14496-10 Section 7.3.3.1
 */
// 从 H264 SPS/PPS 生成 WebCodecs 所需的 codec 字符串和 configuration record。

import { BitReader } from './bitReader';

export interface SpsInfo {
  profileIdc: number;
  /** Constraint flags byte from SPS byte[1] (constraint_set0..5 + reserved_zero_2bits). */
  constraintFlags: number;
  levelIdc: number;
  width: number;
  height: number;
  fps: number;
}

export function parseSps(sps: Uint8Array): SpsInfo {
  if (sps.length < 4) throw new RangeError('parseSps: SPS too short');
  // SPS RBSP (after the NAL header byte):
  //   byte 0: profile_idc
  //   byte 1: constraint_set0..5_flags + reserved_zero_2bits
  //   byte 2: level_idc
  //   byte 3+: seq_parameter_set_id (ue), ...
  // Note: H.264 SPS does NOT have a "profile_compatibility" byte — the byte
  // between profile_idc and level_idc is the 8-bit constraint_flags field.
  // SPS syntax is encoded as RBSP after the one-byte NAL header. Remove
  // emulation-prevention bytes before reading bits; leaving `00 00 03` in the
  // stream shifts every field after it and can produce invalid dimensions/FPS.
  const rbsp = removeEmulationPrevention(sps.subarray(1));
  const br = new BitReader(rbsp.buffer, rbsp.byteOffset, rbsp.byteLength);
  const profileIdc = br.readU(8);
  const constraintFlags = br.readU(8);
  const levelIdc = br.readU(8);
  void constraintFlags; // consumed for completeness; we don't need exact bits for codec string
  br.readUE(); // seq_parameter_set_id
  if (profileIdc === 100 || profileIdc === 110 || profileIdc === 122 || profileIdc === 244 ||
      profileIdc === 44 || profileIdc === 83 || profileIdc === 86 || profileIdc === 118 ||
      profileIdc === 128 || profileIdc === 138 || profileIdc === 139 || profileIdc === 134) {
    const chromaFormatIdc = br.readUE();
    if (chromaFormatIdc === 3) br.skip(1); // separate_colour_plane_flag
    br.readUE(); // bit_depth_luma_minus8
    br.readUE(); // bit_depth_chroma_minus8
    br.skip(1); // qpprime_y_zero_transform_bypass
    if (br.readU1()) {
      // scaling matrix presence; skip scaling lists — we don't need exact values for codec string
      const n = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < n; i++) {
        if (br.readU1()) {
          // lastScale = 8; nextScale = 8; deltaScale = 0
          let lastScale = 8;
          let nextScale = 8;
          if (i < 6) {
            for (let j = 0; j < 16; j++) {
              if (nextScale !== 0) nextScale = (lastScale + br.readSE() + 256) % 256;
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          } else {
            for (let j = 0; j < 64; j++) {
              if (nextScale !== 0) nextScale = (lastScale + br.readSE() + 256) % 256;
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          }
        }
      }
    }
  }
  br.readUE(); // log2_max_frame_num_minus4
  const picOrderCntType = br.readUE();
  if (picOrderCntType === 0) {
    br.readUE(); // log2_max_pic_order_cnt_lsb_minus4
  } else if (picOrderCntType === 1) {
    br.skip(1); // delta_pic_order_always_zero_flag
    br.readSE(); // offset_for_non_ref_pic
    br.readSE(); // offset_for_top_to_bottom_field
    const numRefFramesInPocCycle = br.readUE();
    for (let i = 0; i < numRefFramesInPocCycle; i++) br.readSE();
  }
  br.readUE(); // num_ref_frames
  br.skip(1); // gaps_in_frame_num_value_allowed_flag
  const picWidthInMbsMinus1 = br.readUE();
  const picHeightInMapUnitsMinus1 = br.readUE();
  const frameMbsOnlyFlag = br.readU1();
  if (frameMbsOnlyFlag === 0) br.skip(1); // mb_adaptive_frame_field_flag
  br.skip(1); // direct_8x8_inference_flag
  const frameCroppingFlag = br.readU1();
  let left = 0, right = 0, top = 0, bottom = 0;
  if (frameCroppingFlag) {
    left = br.readUE();
    right = br.readUE();
    top = br.readUE();
    bottom = br.readUE();
  }
  let fps = 0;
  if (br.available() >= 1) {
    const vuiPresent = br.readU1();
    if (vuiPresent) {
    const sarPresent = br.readU1();
    if (sarPresent) {
      const aspectRatioIdc = br.readU(8);
      // Extended_SAR carries two additional 16-bit dimensions.
      if (aspectRatioIdc === 255) br.skip(32);
    }
      const overscanPresent = br.readU1();
      if (overscanPresent) br.skip(1);
      const videoSignalPresent = br.readU1();
      if (videoSignalPresent) {
        br.skip(4);
        if (br.readU1()) {
          br.skip(24);
        }
      }
      const chromaLocPresent = br.readU1();
      if (chromaLocPresent) {
        br.readUE();
        br.readUE();
      }
      const timingPresent = br.readU1();
      if (timingPresent) {
        const fixedFrameRate = br.readU1();
        if (fixedFrameRate) {
          // num_units_in_tick + time_scale
          const numUnits = br.readU(32);
          const timeScale = br.readU(32);
          if (timeScale > 0 && numUnits > 0) fps = timeScale / (2 * numUnits);
        }
      }
    }
  }
  const width = (picWidthInMbsMinus1 + 1) * 16 - (left + right) * 2;
  const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (top + bottom) * 2;
  return {
    profileIdc,
    constraintFlags,
    levelIdc,
    width,
    height,
    fps,
  };
}

export function buildAvcCodecString(sps: SpsInfo): string {
  // AVC1 codec string format: avc1.PPCCLL
  //   PP = profile_idc (hex)
  //   CC = constraint_set0..5 + reserved_zero_2bits byte from SPS (hex)
  //   LL = level_idc (hex)
  // The CC byte is the raw byte we read directly from SPS byte[1] — there's no
  // "profile_compatibility" field in H.264 SPS (ISO/IEC 14496-10 §7.3.3.1).
  // NOTE: WebCodecs requires the codec string to be lowercase ("avc1.…", not "AVC1.…").
  const profileHex = sps.profileIdc.toString(16).padStart(2, '0');
  const constraintHex = (sps.constraintFlags & 0xff).toString(16).padStart(2, '0');
  const levelHex = sps.levelIdc.toString(16).padStart(2, '0');
  return `avc1.${profileHex}${constraintHex}${levelHex}`;
}

/**
 * Build AVCDecoderConfigurationRecord (length-prefixed SPS + PPS) for WebCodecs VideoDecoder.description.
 * Spec: ISO/IEC 14496-15 Section 5.2.4.1
 */
export function buildAvcDescription(sps: Uint8Array, pps: Uint8Array): ArrayBuffer {
  // configurationVersion=1, AVCProfileIndication, profile_compatibility, AVCLevelIndication,
  // lengthSizeMinusOne=3 (4 bytes), numOfSPS=1, numOfPPS=1
  const buf = new Uint8Array(11 + sps.length + pps.length);
  buf[0] = 1; // configurationVersion
  buf[1] = sps[1] ?? 0; // AVCProfileIndication
  buf[2] = sps[2] ?? 0; // profile_compatibility
  buf[3] = sps[3] ?? 0; // AVCLevelIndication
  buf[4] = 0xff;        // lengthSizeMinusOne=3 + 0xFC reserved
  buf[5] = 0xe1;        // 0xE0 reserved + numOfSPS=1
  buf[6] = (sps.length >> 8) & 0xff;
  buf[7] = sps.length & 0xff;
  buf.set(sps, 8);
  buf[8 + sps.length] = 1; // numOfPPS
  buf[9 + sps.length] = (pps.length >> 8) & 0xff;
  buf[10 + sps.length] = pps.length & 0xff;
  buf.set(pps, 11 + sps.length);
  return buf.buffer;
}

function removeEmulationPrevention(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  let length = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (i >= 2 && bytes[i] === 0x03 && bytes[i - 1] === 0x00 && bytes[i - 2] === 0x00) {
      continue;
    }
    out[length++] = bytes[i]!;
  }
  return out.subarray(0, length);
}
