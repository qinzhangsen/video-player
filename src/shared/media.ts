/**
 * 媒体类型：视频/音频配置和数据包。
 * 与协议无关。AVC/HEVC NALU 数据带长度前缀，与 FLV 解复用器输出并由
 * WebCodecs/FFmpeg 接受的 AVC/HVCC 负载格式一致。
 */

export type VideoCodecString =
  | 'avc1.42E01F'   // H264 Baseline 3.1 占位值；实际字符串来自 SPS
  | string;         // VideoDecoder.isConfigSupported 返回的任意 codec 字符串

export interface VideoConfig {
  codec: string;            // 例如 'avc1.42E01F' 或 'hvc1.1.6.L93.B0'
  description?: ArrayBuffer; // AVCDecoderConfigurationRecord / HEVCDecoderConfigurationRecord 配置描述
  codedWidth: number;
  codedHeight: number;
  displayAspectRatio?: number;
  /** 裸流生成时间轴时使用的名义帧率。 */
  frameRate?: number;
  /** 长度前缀字节数减一；FLV AVC/HEVC 通常为 3，即每个 NALU 前有 4 字节长度。 */
  lengthSizeMinusOne?: number;
}

export interface VideoPacket {
  type: 'video';
  codec: 'avc' | 'hevc';
  isKeyFrame: boolean;
  pts: number;   // 毫秒
  dts: number;   // 毫秒
  duration: number; // 毫秒（可选）
  /** FLV 视频 tag 中的长度前缀 NALU 数据，保持 demuxer 原始格式。 */
  data: ArrayBuffer;
}

export interface AudioConfig {
  codec: 'aac' | 'opus' | 'mp3' | 'pcma' | 'pcmu';
  sampleRate: number;
  numberOfChannels: number;
  /** AAC：AudioSpecificConfig 字节。 */
  description?: ArrayBuffer;
}

export interface AudioPacket {
  type: 'audio';
  isKeyFrame: false;
  pts: number;
  dts: number;
  duration: number;
  data: ArrayBuffer;
  /** AAC 原始帧（不含 ADTS）、Opus 数据包等。 */
}
