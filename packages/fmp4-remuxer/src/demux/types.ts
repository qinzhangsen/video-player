export type DemuxSeverity = 'warning' | 'recoverable' | 'fatal';

export type DemuxErrorCode =
  | 'FLV_INVALID_SIGNATURE'
  | 'FLV_INVALID_DATA_OFFSET'
  | 'FLV_TAG_TOO_LARGE'
  | 'FLV_PREVIOUS_TAG_SIZE_MISMATCH'
  | 'FLV_UNSUPPORTED_VIDEO_CODEC'
  | 'FLV_UNSUPPORTED_AUDIO_CODEC'
  | 'AVC_CONFIG_INVALID'
  | 'AVC_NALU_INVALID'
  | 'HEVC_CONFIG_INVALID'
  | 'HEVC_NALU_INVALID'
  | 'AAC_CONFIG_INVALID'
  | 'AMF_INVALID'
  | 'DEMUX_BUFFER_OVERFLOW';

export interface DemuxError {
  code: DemuxErrorCode;
  severity: DemuxSeverity;
  message: string;
  byteOffset?: number;
  tagType?: number;
  codec?: string;
  detail?: unknown;
}

export interface DemuxFeedContext {
  byteOffset?: number;
  timestampBase?: number;
  discontinuity?: boolean;
}

export interface DemuxFeedResult {
  consumed: number;
  bufferedBytes: number;
  parsedTags: number;
}

export interface FlvProbeResult {
  match: boolean;
  needMoreData?: boolean;
  consumed?: number;
  dataOffset?: number;
  hasAudioTrack?: boolean;
  hasVideoTrack?: boolean;
}

export interface VideoTrackConfig {
  type: 'video';
  trackId: number;
  codec: 'avc' | 'hevc';
  codecString: string;
  timescale: number;
  duration: number;
  codedWidth: number;
  codedHeight: number;
  presentWidth: number;
  presentHeight: number;
  frameRate: number;
  frameRateFixed: boolean;
  frameRateNumerator: number;
  frameRateDenominator: number;
  refSampleDuration: number;
  profile: string;
  level: string;
  bitDepth: number;
  refFrames: number;
  chromaFormat: number;
  chromaFormatString: string;
  sarNum: number;
  sarDen: number;
  decoderConfig: Uint8Array;
  naluLengthSize: 1 | 2 | 3 | 4;
  generation: number;
}

export interface AudioTrackConfig {
  type: 'audio';
  trackId: number;
  codec: 'aac';
  codecString: string;
  timescale: number;
  duration: number;
  sampleRate: number;
  channelCount: number;
  refSampleDuration: number;
  decoderConfig: Uint8Array;
  generation: number;
}

export type TrackConfig = VideoTrackConfig | AudioTrackConfig;

export interface TrackConfigEvent {
  type: 'audio' | 'video';
  reason: 'initial' | 'changed';
  generation: number;
  config: TrackConfig;
}

export interface VideoSample {
  type: 'video';
  codec: 'avc' | 'hevc';
  dts: number;
  pts: number;
  cts: number;
  duration?: number;
  isKeyframe: boolean;
  data: Uint8Array;
  naluLengthSize: 1 | 2 | 3 | 4;
  filePosition?: number;
  configGeneration: number;
}

export interface AudioSample {
  type: 'audio';
  codec: 'aac';
  dts: number;
  pts: number;
  duration: number;
  data: Uint8Array;
  configGeneration: number;
}

export interface ExternalAudioConfig {
  codec: 'pcma' | 'pcmu';
  sampleRate: number;
  channelCount: number;
  generation: number;
}

export interface ExternalAudioSample {
  codec: 'pcma' | 'pcmu';
  dts: number;
  pts: number;
  duration: number;
  data: Uint8Array;
  configGeneration: number;
}

export interface VideoTimestampEvent {
  dts: number;
  pts: number;
}

export type AmfValue = number | boolean | string | Date | null | undefined
  | AmfValue[] | { [key: string]: AmfValue };

export interface AmfScriptData {
  [key: string]: AmfValue;
}

export interface KeyframesIndex {
  times: number[];
  filepositions: number[];
}

/** H.264/H.265 SEI 消息；type=5 时 uuid/userData 为 user_data_unregistered。 */
export interface SeiMessage {
  type: number;
  size: number;
  payload: Uint8Array;
  uuid?: Uint8Array;
  userData?: Uint8Array;
  pts: number;
  codec: 'h264' | 'h265';
}

export interface DemuxMediaInfo {
  duration: number;
  hasAudio: boolean;
  hasVideo: boolean;
  audioCodec?: string;
  videoCodec?: string;
  audioSampleRate?: number;
  audioChannelCount?: number;
  width?: number;
  height?: number;
  fps?: number;
  profile?: string;
  level?: string;
  bitDepth?: number;
  refFrames?: number;
  chromaFormat?: string;
  sarNum?: number;
  sarDen?: number;
  audioDataRate?: number;
  videoDataRate?: number;
  metadata?: Record<string, AmfValue>;
  hasKeyframesIndex?: boolean;
  keyframesIndex?: KeyframesIndex | null;
  mimeType?: string;
}

export interface DemuxEvents {
  trackConfig: TrackConfigEvent;
  videoSample: VideoSample;
  audioSample: AudioSample;
  externalAudioConfig: ExternalAudioConfig;
  externalAudioSample: ExternalAudioSample;
  videoTimestamp: VideoTimestampEvent;
  metadata: Record<string, AmfValue>;
  scriptData: AmfScriptData;
  sei: SeiMessage;
  mediaInfo: DemuxMediaInfo;
  error: DemuxError;
}

export interface StreamingDemuxer {
  feed(data: Uint8Array, context?: DemuxFeedContext): DemuxFeedResult;
  flush(): void;
  reset(): void;
  destroy(): void;
  on<E extends keyof DemuxEvents>(
    event: E,
    listener: (payload: DemuxEvents[E]) => void,
  ): () => void;
}

export interface FlvDemuxerOptions {
  maxBufferedBytes?: number;
  maxTagSize?: number;
  validatePreviousTagSize?: boolean;
  audioOnly?: boolean;
}
