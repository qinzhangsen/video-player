export type TrackType = 'audio' | 'video';

export interface MpegtsRemuxerConfig {
  isLive?: boolean;
  fixAudioTimestampGap?: boolean;
}

export interface NaluUnit {
  type?: number;
  data: Uint8Array;
}

export interface DemuxVideoSample {
  dts: number;
  pts?: number;
  cts: number;
  isKeyframe: boolean;
  fileposition?: number;
  length: number;
  units: NaluUnit[];
}

export interface DemuxAudioSample {
  dts: number;
  pts?: number;
  length: number;
  unit: Uint8Array;
}

export interface DemuxTrack<TSample> {
  type: TrackType;
  id: number;
  sequenceNumber: number;
  samples: TSample[];
  length: number;
}

export type DemuxVideoTrack = DemuxTrack<DemuxVideoSample>;
export type DemuxAudioTrack = DemuxTrack<DemuxAudioSample>;

interface CommonMetadata {
  type: TrackType;
  id: number;
  timescale: number;
  duration: number;
  codec: string;
  originalCodec?: string;
  refSampleDuration: number;
}

export interface VideoMetadata extends CommonMetadata {
  type: 'video';
  codecWidth: number;
  codecHeight: number;
  presentWidth: number;
  presentHeight: number;
  profile?: string;
  level?: string;
  bitDepth?: number;
  refFrames?: number;
  chromaFormat?: number;
  chromaFormatString?: string;
  sarRatio?: { width: number; height: number };
  frameRate?: {
    fixed: boolean;
    fps: number;
    fps_num: number;
    fps_den: number;
  };
  avcc?: Uint8Array;
  hvcc?: Uint8Array;
  av1c?: Uint8Array;
}

export interface AudioMetadata extends CommonMetadata {
  type: 'audio';
  channelCount: number;
  audioSampleRate: number;
  config: number[] | Uint8Array;
  channelConfigCode?: number;
}

export type TrackMetadata = AudioMetadata | VideoMetadata;

export interface SampleFlags {
  isLeading: number;
  dependsOn: number;
  isDependedOn: number;
  hasRedundancy: number;
  isNonSync?: number;
}

export interface Mp4Sample {
  dts: number;
  pts: number;
  cts: number;
  duration: number;
  size: number;
  originalDts: number;
  flags: SampleFlags;
  unit?: Uint8Array;
  units?: ReadonlyArray<NaluUnit>;
  isKeyframe?: boolean;
}

export interface SampleInfo {
  dts: number;
  pts: number;
  duration: number;
  originalDts: number;
  isSyncPoint: boolean;
  fileposition: number | null;
}

export interface MediaSegmentInfo {
  beginDts: number;
  endDts: number;
  beginPts: number;
  endPts: number;
  originalBeginDts: number;
  originalEndDts: number;
  syncPoints: SampleInfo[];
  firstSample: SampleInfo;
  lastSample: SampleInfo;
}

export interface InitSegment {
  type: TrackType;
  data: ArrayBuffer;
  codec: string;
  container: string;
  mediaDuration: number;
}

export interface MediaSegment {
  type: TrackType;
  data: ArrayBuffer;
  sampleCount: number;
  info: MediaSegmentInfo;
  timestampOffset?: number;
}

export interface DemuxProducer {
  onDataAvailable: ((audioTrack: DemuxAudioTrack | null, videoTrack: DemuxVideoTrack | null) => void) | null;
  onTrackMetadata: ((type: TrackType, metadata: TrackMetadata) => void) | null;
}

export type InitSegmentCallback = (type: TrackType, segment: InitSegment) => void;
export type MediaSegmentCallback = (type: TrackType, segment: MediaSegment) => void;
