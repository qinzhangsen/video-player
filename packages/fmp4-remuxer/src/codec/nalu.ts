/**
 * H264（Annex-B）和 H265（Annex-B）的 NALU 头工具。
 * 参考标准：
   - H264: ISO/IEC 14496-10 / ITU-T H.264, Section 7.3.1
   - H265: ISO/IEC 23008-2 / ITU-T H.265, Section 7.3.1.2
 */
// NALU 头用于识别关键帧、VPS/SPS/PPS 以及判断 FLV 包是否需要丢弃。

export const ANNEX_B_START_CODE_3 = new Uint8Array([0x00, 0x00, 0x01]);
export const ANNEX_B_START_CODE_4 = new Uint8Array([0x00, 0x00, 0x00, 0x01]);

/** 提取 H264 禁止位和 NAL 类型。 */
export function parseAvcNaluHeader(byte0: number, _byte1: number) {
  const forbiddenZeroBit = byte0 >>> 7;
  const nalRefIdc = (byte0 >>> 5) & 0x03;
  const nalUnitType = byte0 & 0x1f;
  return { forbiddenZeroBit, nalRefIdc, nalUnitType };
}

/** 关注的 H264 NAL 单元类型。 */
export enum H264NalUnitType {
  Unspecified = 0,
  SliceNonIdr = 1,
  SliceDataA = 2,
  SliceDataB = 3,
  SliceDataC = 4,
  SliceIdr = 5,
  Sei = 6,
  Sps = 7,
  Pps = 8,
  Aud = 9,
  EndOfSequence = 10,
  EndOfStream = 11,
  Filler = 12,
  SpsExt = 13,
  PrefixNal = 14,
  SubsetSps = 15,
  DepthParameterSet = 16,
}

/** H265 NAL 单元类型（取自第一个字节）。 */
export enum H265NalUnitType {
  TrailN = 0,
  TrailR = 1,
  TsaN = 2,
  TsaR = 3,
  StsaN = 4,
  StsaR = 5,
  RadlN = 6,
  RadlR = 7,
  RaslN = 8,
  RaslR = 9,
  BlaWLp = 16,
  BlaWRadl = 17,
  BlaNLp = 18,
  IdrWRadl = 19,
  IdrNLp = 20,
  CraNut = 21,
  Vps = 32,
  Sps = 33,
  Pps = 34,
  Aud = 35,
  PrefixSei = 39,
  SuffixSei = 40,
}

/** H265 NAL 头部长度为 2 字节。 */
export function parseHevcNaluHeader(byte0: number, byte1: number) {
  const forbiddenZeroBit = byte0 >>> 7;
  const nalUnitType = (byte0 >>> 1) & 0x3f;
  const nuhLayerId = ((byte0 & 0x01) << 5) | ((byte1 >>> 3) & 0x1f);
  const nuhTemporalIdPlus1 = byte1 & 0x07;
  return { forbiddenZeroBit, nalUnitType, nuhLayerId, nuhTemporalIdPlus1 };
}
