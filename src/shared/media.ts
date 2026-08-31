/**
 * Media types: video / audio configs and packets.
 * Protocol-agnostic. AVC/HEVC NALU data is length-prefixed, matching the
 * AVC/HVCC payload emitted by the FLV demuxer and accepted by WebCodecs/FFmpeg.
 */

export type VideoCodecString =
  | 'avc1.42E01F'   // H264 Baseline 3.1 placeholder; real string from SPS
  | string;         // any codec string returned by VideoDecoder.isConfigSupported

export interface VideoConfig {
  codec: string;            // e.g. 'avc1.42E01F' or 'hvc1.1.6.L93.B0'
  description?: ArrayBuffer; // AVCDecoderConfigurationRecord / HEVCDecoderConfigurationRecord
  codedWidth: number;
  codedHeight: number;
  displayAspectRatio?: number;
  /** Number of extraData bytes for length-prefixed NALUs (4 for Annex-B-compatible; actual demuxer output is Annex-B) */
  lengthSizeMinusOne?: number;
}

export interface VideoPacket {
  type: 'video';
  codec: 'avc' | 'hevc';
  isKeyFrame: boolean;
  pts: number;   // ms
  dts: number;   // ms
  duration: number; // ms (optional)
  data: ArrayBuffer; // Annex-B format (already has 0x00000001 start codes)
}

export interface AudioConfig {
  codec: 'aac' | 'opus' | 'mp3';
  sampleRate: number;
  numberOfChannels: number;
  /** AAC: AudioSpecificConfig bytes */
  description?: ArrayBuffer;
}

export interface AudioPacket {
  type: 'audio';
  isKeyFrame: false;
  pts: number;
  dts: number;
  duration: number;
  data: ArrayBuffer;
  /** AAC raw frame (without ADTS), Opus packet, etc. */
}

export type EncodedPacket = VideoPacket | AudioPacket;
