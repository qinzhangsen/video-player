/**
 * 解析 H264 SPS 并构造 codec 字符串。
 * 用于从原始 SPS NALU 生成 WebCodecs codec 字符串（"avc1.PPCCLL"）。
 *
 * 参考标准：ISO/IEC 14496-10 第 7.3.3.1 节。
 */
// 从 H264 SPS/PPS 生成 WebCodecs 所需的 codec 字符串和 configuration record。

import { BitReader } from './bitReader';

export interface SpsInfo {
  profileIdc: number;
  /** SPS byte[1] 中的约束标志字节（constraint_set0..5 + reserved_zero_2bits）。 */
  constraintFlags: number;
  levelIdc: number;
  width: number;
  height: number;
  fps: number;
}

export function parseSps(sps: Uint8Array): SpsInfo {
  if (sps.length < 4) throw new RangeError('parseSps: SPS too short');
  // SPS RBSP（NAL 头字节之后）：
  //   第 0 字节：profile_idc
  //   第 1 字节：constraint_set0..5_flags + reserved_zero_2bits
  //   第 2 字节：level_idc
  //   byte 3+：seq_parameter_set_id（ue）等
  // 注意：H.264 SPS 没有 "profile_compatibility" 字节，
  // profile_idc 和 level_idc 之间的字节是 8 位的 constraint_flags 字段。
  // SPS 语法在单字节 NAL 头之后以 RBSP 编码。读取位之前必须移除防模拟起始码字节；
  // 如果保留流中的 `00 00 03`，其后的字段会整体错位，可能得到错误的尺寸/FPS。
  const rbsp = removeEmulationPrevention(sps.subarray(1));
  const br = new BitReader(rbsp.buffer, rbsp.byteOffset, rbsp.byteLength);
  const profileIdc = br.readU(8);
  const constraintFlags = br.readU(8);
  const levelIdc = br.readU(8);
  void constraintFlags; // 为完整性读取；构造 codec 字符串不需要具体位值
  br.readUE(); // 序列参数集 ID（seq_parameter_set_id）
  if (profileIdc === 100 || profileIdc === 110 || profileIdc === 122 || profileIdc === 244 ||
      profileIdc === 44 || profileIdc === 83 || profileIdc === 86 || profileIdc === 118 ||
      profileIdc === 128 || profileIdc === 138 || profileIdc === 139 || profileIdc === 134) {
    const chromaFormatIdc = br.readUE();
    if (chromaFormatIdc === 3) br.skip(1); // separate_colour_plane_flag
    br.readUE(); // 亮度位深减 8（bit_depth_luma_minus8）
    br.readUE(); // 色度位深减 8（bit_depth_chroma_minus8）
    br.skip(1); // qpprime_y_zero_transform_bypass
    if (br.readU1()) {
      // 存在缩放矩阵；跳过缩放列表，因为构造 codec 字符串不需要精确值。
      const n = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < n; i++) {
        if (br.readU1()) {
          // 初始值：lastScale = 8、nextScale = 8、deltaScale = 0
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
  try {
    if (br.available() >= 1) {
      const vuiPresent = br.readU1();
      if (vuiPresent) {
        const sarPresent = br.readU1();
        if (sarPresent) {
          const aspectRatioIdc = br.readU(8);
          // Extended_SAR 还携带两个 16 位尺寸值。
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
          const numUnits = br.readU(32);
          const timeScale = br.readU(32);
          const fixedFrameRate = br.readU1();
          if (fixedFrameRate && timeScale > 0 && numUnits > 0) {
            fps = timeScale / (2 * numUnits);
          }
        }
      }
    }
  } catch {
    // VUI 是可选信息。部分实时编码器会省略尾部字段或携带非标准扩展；
    // 尺寸/profile/level 已经解析成功时，不应仅因帧率读取失败而丢弃整个 SPS。
    fps = 0;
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
  // AVC1 codec 字符串格式：avc1.PPCCLL
  //   PP = profile_idc（十六进制）
  //   CC = SPS 中 constraint_set0..5 + reserved_zero_2bits 字节（十六进制）
  //   LL = level_idc（十六进制）
  // CC 字节直接读取自 SPS byte[1]；H.264 SPS 中没有
  // "profile_compatibility" 字段（ISO/IEC 14496-10 §7.3.3.1）。
  // 注意：WebCodecs 要求 codec 字符串使用小写（"avc1.…"，而非 "AVC1.…"）。
  const profileHex = sps.profileIdc.toString(16).padStart(2, '0');
  const constraintHex = (sps.constraintFlags & 0xff).toString(16).padStart(2, '0');
  const levelHex = sps.levelIdc.toString(16).padStart(2, '0');
  return `avc1.${profileHex}${constraintHex}${levelHex}`;
}

/**
 * 为 WebCodecs VideoDecoder.description 构造 AVCDecoderConfigurationRecord（长度前缀的 SPS + PPS）。
 * 规范：ISO/IEC 14496-15 第 5.2.4.1 节。
 */
export function buildAvcDescription(sps: Uint8Array, pps: Uint8Array): ArrayBuffer {
  // configurationVersion=1、AVCProfileIndication、profile_compatibility、AVCLevelIndication（配置字段）,
  // lengthSizeMinusOne=3（4 字节）、numOfSPS=1、numOfPPS=1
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
