/**
 * NALU header utilities for H264 (Annex-B) and H265 (Annex-B).
 * Reference:
   - H264: ISO/IEC 14496-10 / ITU-T H.264, Section 7.3.1
   - H265: ISO/IEC 23008-2 / ITU-T H.265, Section 7.3.1.2
 */
// NALU 头用于识别关键帧、VPS/SPS/PPS 以及判断 FLV 包是否需要丢弃。

const ANNEX_B_START_CODE_3 = new Uint8Array([0x00, 0x00, 0x01]);
const ANNEX_B_START_CODE_4 = new Uint8Array([0x00, 0x00, 0x00, 0x01]);

/** Forbidden bit + NAL type extraction (H264) */
export function parseAvcNaluHeader(byte0: number, _byte1: number) {
  const forbiddenZeroBit = byte0 >>> 7;
  const nalRefIdc = (byte0 >>> 5) & 0x03;
  const nalUnitType = byte0 & 0x1f;
  return { forbiddenZeroBit, nalRefIdc, nalUnitType };
}

/** H264 NAL unit types we care about */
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

/** H265 NAL unit types (from first byte) */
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

/** H265 NAL header is 2 bytes */
export function parseHevcNaluHeader(byte0: number, byte1: number) {
  const forbiddenZeroBit = byte0 >>> 7;
  const nalUnitType = (byte0 >>> 1) & 0x3f;
  const nuhLayerId = ((byte0 & 0x01) << 5) | ((byte1 >>> 3) & 0x1f);
  const nuhTemporalIdPlus1 = byte1 & 0x07;
  return { forbiddenZeroBit, nalUnitType, nuhLayerId, nuhTemporalIdPlus1 };
}

export function isH264KeyFrame(nalType: number): boolean {
  return nalType === H264NalUnitType.SliceIdr;
}

export function isHevcKeyFrame(nalType: number): boolean {
  return (
    nalType === H265NalUnitType.IdrWRadl ||
    nalType === H265NalUnitType.IdrNLp ||
    nalType === H265NalUnitType.BlaWLp ||
    nalType === H265NalUnitType.BlaWRadl ||
    nalType === H265NalUnitType.BlaNLp ||
    nalType === H265NalUnitType.CraNut
  );
}

export { ANNEX_B_START_CODE_3, ANNEX_B_START_CODE_4 };
