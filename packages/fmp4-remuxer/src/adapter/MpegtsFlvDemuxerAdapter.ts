import { FlvDemuxer } from '../demux/FlvDemuxer.js';
import type {
  AudioSample,
  AudioTrackConfig,
  DemuxMediaInfo,
  ExternalAudioConfig,
  ExternalAudioSample,
  FlvProbeResult,
  TrackConfigEvent,
  SeiMessage,
  VideoSample,
  VideoTrackConfig,
} from '../demux/types.js';
import type {
  DemuxAudioTrack,
  DemuxVideoTrack,
  TrackMetadata,
} from '../core/types.js';

interface LoaderLike {
  onDataArrival: ((data: ArrayBuffer, byteStart: number) => number) | null;
}

interface AdapterConfig {
  enableExternalAudio?: boolean;
}

interface MpegtsExternalAudioPacket extends Omit<ExternalAudioSample, 'data'> {
  /** Worker transferable；必须独立于 FLV 输入缓冲，避免 transfer 时 detach 后续 Tag。 */
  data: ArrayBuffer;
}

/**
 * 将统一 FLV demuxer 适配成 MSE Player 沿用的 TransmuxingController 接口。
 * 网络 IO、fMP4 remux、MSE 与 seek 仍由 `@hq-video/mse-player` 管理。
 */
export class MpegtsFlvDemuxerAdapter {
  static probe(data: ArrayBuffer | Uint8Array): FlvProbeResult {
    return FlvDemuxer.probe(data);
  }

  onTrackMetadata: ((type: 'audio' | 'video', metadata: TrackMetadata) => void) | null = null;
  onDataAvailable: ((audioTrack: DemuxAudioTrack | null | undefined, videoTrack: DemuxVideoTrack | null | undefined) => void) | null = null;
  onMediaInfo: ((mediaInfo: Record<string, unknown>) => void) | null = null;
  onMetaDataArrived: ((metadata: Record<string, unknown>) => void) | null = null;
  onScriptDataArrived: ((data: Record<string, unknown>) => void) | null = null;
  onSeiArrived: ((data: unknown) => void) | null = null;
  onExternalAudioConfig: ((config: ExternalAudioConfig) => void) | null = null;
  onExternalAudioData: ((packet: MpegtsExternalAudioPacket) => void) | null = null;
  onVideoTimestamp: ((pts: number) => void) | null = null;
  onError: ((type: string, message: string) => void) | null = null;

  private readonly demuxer: FlvDemuxer;
  private readonly config: AdapterConfig;
  private videoTrack: DemuxVideoTrack = emptyVideoTrack();
  private audioTrack: DemuxAudioTrack = emptyAudioTrack();
  private timestampBaseValue = 0;
  private durationValue = 0;
  private hasAudioOverride: boolean | undefined;
  private hasVideoOverride: boolean | undefined;
  private lastMediaInfo: DemuxMediaInfo | null = null;
  private audioMetadataReady = false;
  private videoMetadataReady = false;

  constructor(_probeData: FlvProbeResult, config: AdapterConfig = {}) {
    this.config = config;
    this.demuxer = new FlvDemuxer();
    this.bindEvents();
  }

  get timestampBase(): number { return this.timestampBaseValue; }
  set timestampBase(value: number) { this.timestampBaseValue = value; }
  get overridedDuration(): number { return this.durationValue; }
  set overridedDuration(value: number) { this.durationValue = value; }
  set overridedHasAudio(value: boolean) { this.hasAudioOverride = value; }
  set overridedHasVideo(value: boolean) { this.hasVideoOverride = value; }

  bindDataSource(loader: LoaderLike): this {
    loader.onDataArrival = this.parseChunks.bind(this);
    return this;
  }

  parseChunks(chunk: ArrayBuffer, byteStart: number): number {
    this.demuxer.feed(new Uint8Array(chunk), {
      byteOffset: byteStart,
      timestampBase: this.timestampBaseValue,
    });
    this.dispatchTracks();
    return chunk.byteLength;
  }

  resetMediaInfo(): void {
    this.lastMediaInfo = null;
  }

  destroy(): void {
    this.demuxer.destroy();
    this.videoTrack = emptyVideoTrack();
    this.audioTrack = emptyAudioTrack();
    this.clearCallbacks();
  }

  private bindEvents(): void {
    this.demuxer.on('trackConfig', (event) => this.handleTrackConfig(event));
    this.demuxer.on('videoSample', (sample) => this.handleVideoSample(sample));
    this.demuxer.on('audioSample', (sample) => this.handleAudioSample(sample));
    this.demuxer.on('externalAudioConfig', (config) => {
      // G.711 不进入 MP4；即使应用未开启外置音频，也应视为音频轨配置已识别，
      // 否则声明了 audio 的 FLV 会永久阻塞视频 sample 派发。
      this.audioMetadataReady = true;
      if (this.config.enableExternalAudio === true) this.onExternalAudioConfig?.(config);
    });
    this.demuxer.on('externalAudioSample', (sample) => {
      if (this.config.enableExternalAudio === true) {
        this.onExternalAudioData?.({
          ...sample,
          // sample.data 可能只是完整 FLV 网络块上的一个视图。不能直接 transfer
          // sample.data.buffer，否则会 detach 尚未解析的后续 FLV Tag。
          data: copyToArrayBuffer(sample.data),
        });
      }
    });
    this.demuxer.on('videoTimestamp', ({ pts }) => this.onVideoTimestamp?.(pts));
    this.demuxer.on('metadata', (metadata) => this.onMetaDataArrived?.({ ...metadata }));
    this.demuxer.on('scriptData', (data) => this.onScriptDataArrived?.({ ...data }));
    this.demuxer.on('sei', (message) => this.onSeiArrived?.(toMpegtsSei(message)));
    this.demuxer.on('mediaInfo', (info) => {
      this.lastMediaInfo = info;
      this.emitMediaInfo();
    });
    this.demuxer.on('error', (error) => {
      // 旧 mpegts.js 对 PreviousTagSize 等容错问题只记录 warning，不会触发
      // DEMUX_ERROR。适配器同样只向上报告 recoverable/fatal 错误。
      if (error.severity === 'warning') return;
      const category = error.code.includes('UNSUPPORTED') ? 'CodecUnsupported' : 'FormatError';
      this.onError?.(category, error.message);
    });
  }

  private handleTrackConfig(event: TrackConfigEvent): void {
    if (event.reason === 'changed') this.dispatchTracks();
    const metadata = event.type === 'video'
      ? toVideoMetadata(event.config as VideoTrackConfig, this.durationValue)
      : toAudioMetadata(event.config as AudioTrackConfig, this.durationValue);
    this.onTrackMetadata?.(event.type, metadata);
    if (event.type === 'video') this.videoMetadataReady = true;
    else this.audioMetadataReady = true;
  }

  private handleVideoSample(sample: VideoSample): void {
    const units = splitLengthPrefixedViews(sample.data, sample.naluLengthSize, sample.codec);
    this.videoTrack.samples.push({
      dts: sample.dts,
      pts: sample.pts,
      cts: sample.cts,
      isKeyframe: sample.isKeyframe,
      fileposition: sample.filePosition,
      length: sample.data.byteLength,
      units,
    });
    this.videoTrack.length += sample.data.byteLength;
  }

  private handleAudioSample(sample: AudioSample): void {
    this.audioTrack.samples.push({
      dts: sample.dts,
      pts: sample.pts,
      length: sample.data.byteLength,
      unit: sample.data,
    });
    this.audioTrack.length += sample.data.byteLength;
  }

  private dispatchTracks(): void {
    if (this.audioTrack.length === 0 && this.videoTrack.length === 0) return;
    const hasAudio = this.hasAudioOverride ?? this.lastMediaInfo?.hasAudio ?? false;
    const hasVideo = this.hasVideoOverride ?? this.lastMediaInfo?.hasVideo ?? false;
    const ready = (!hasAudio || this.audioMetadataReady || this.config.enableExternalAudio === true)
      && (!hasVideo || this.videoMetadataReady);
    if (!ready) return;
    // 与上游 mpegts.js 保持一致：把"同一个" track 对象交给 remuxer，由 remuxer
    // 在真正消费掉样本后自行清空（MP4Remuxer._remuxVideo 里 `track.samples = []`）。
    // 关键点是 remuxer 的提前返回分支（只有 1 个样本等下一帧推断时长、等关键帧、
    // 元数据未就绪）不能丢数据 —— 样本必须留在 track 里等下一次派发。
    // 早期实现每次派发后都换成空 track，等价于把未消费的样本直接丢弃，
    // 直播小 stash 下会出现"单样本批次"被整帧丢掉（花屏直到下一个 IDR）。
    this.onDataAvailable?.(
      this.audioTrack.length > 0 ? this.audioTrack : undefined,
      this.videoTrack.length > 0 ? this.videoTrack : undefined,
    );
  }

  private emitMediaInfo(): void {
    if (!this.lastMediaInfo) return;
    const info = this.lastMediaInfo;
    const hasAudio = this.hasAudioOverride ?? info.hasAudio;
    const hasVideo = this.hasVideoOverride ?? info.hasVideo;
    const audioReady = !hasAudio || Boolean(info.audioCodec && info.audioSampleRate && info.audioChannelCount);
    const videoReady = !hasVideo || Boolean(info.videoCodec && info.width && info.height && info.fps);
    // 与上游 FLVDemuxer 行为保持一致：轨道声明存在时，必须等配置到齐后再发布 MEDIA_INFO。
    if (!audioReady || !videoReady || !info.mimeType) return;
    this.onMediaInfo?.({
      mimeType: info.mimeType ?? null,
      duration: this.durationValue || info.duration || 0,
      hasAudio,
      hasVideo,
      audioCodec: info.audioCodec ?? null,
      videoCodec: info.videoCodec ?? null,
      audioDataRate: info.audioDataRate ?? null,
      videoDataRate: info.videoDataRate ?? null,
      audioSampleRate: info.audioSampleRate ?? null,
      audioChannelCount: info.audioChannelCount ?? null,
      width: info.width ?? null,
      height: info.height ?? null,
      fps: info.fps ?? null,
      profile: info.profile ?? 'Unknown',
      level: info.level ?? 'Unknown',
      refFrames: info.refFrames ?? 0,
      chromaFormat: info.chromaFormat ?? 'Unknown',
      sarNum: info.sarNum ?? 1,
      sarDen: info.sarDen ?? 1,
      metadata: info.metadata ?? null,
      segments: null,
      segmentCount: null,
      hasKeyframesIndex: info.hasKeyframesIndex ?? false,
      keyframesIndex: info.keyframesIndex ?? null,
    });
  }

  private clearCallbacks(): void {
    this.onTrackMetadata = null;
    this.onDataAvailable = null;
    this.onMediaInfo = null;
    this.onMetaDataArrived = null;
    this.onScriptDataArrived = null;
    this.onSeiArrived = null;
    this.onExternalAudioConfig = null;
    this.onExternalAudioData = null;
    this.onVideoTimestamp = null;
    this.onError = null;
  }
}

function emptyVideoTrack(): DemuxVideoTrack {
  return { type: 'video', id: 1, sequenceNumber: 0, samples: [], length: 0 };
}

function emptyAudioTrack(): DemuxAudioTrack {
  return { type: 'audio', id: 2, sequenceNumber: 0, samples: [], length: 0 };
}

function toVideoMetadata(config: VideoTrackConfig, duration: number): TrackMetadata {
  return {
    type: 'video', id: config.trackId, timescale: config.timescale,
    duration: duration || config.duration, codec: config.codecString,
    refSampleDuration: config.refSampleDuration,
    codecWidth: config.codedWidth, codecHeight: config.codedHeight,
    presentWidth: config.presentWidth, presentHeight: config.presentHeight,
    profile: config.profile, level: config.level, bitDepth: config.bitDepth,
    refFrames: config.refFrames, chromaFormat: config.chromaFormat,
    chromaFormatString: config.chromaFormatString,
    sarRatio: { width: config.sarNum, height: config.sarDen },
    frameRate: {
      fixed: config.frameRateFixed,
      fps: config.frameRate,
      fps_num: config.frameRateNumerator,
      fps_den: config.frameRateDenominator,
    },
    ...(config.codec === 'avc' ? { avcc: config.decoderConfig } : { hvcc: config.decoderConfig }),
  };
}

function toMpegtsSei(message: SeiMessage): Record<string, unknown> {
  return {
    type: message.type,
    size: message.size,
    uuid: message.uuid,
    user_data: message.userData,
    pts: message.pts,
  };
}

function copyToArrayBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

function toAudioMetadata(config: AudioTrackConfig, duration: number): TrackMetadata {
  return {
    type: 'audio', id: config.trackId, timescale: config.timescale,
    duration: duration || config.duration, codec: config.codecString,
    originalCodec: config.codecString, refSampleDuration: config.refSampleDuration,
    channelCount: config.channelCount, audioSampleRate: config.sampleRate,
    config: config.decoderConfig,
  };
}

function splitLengthPrefixedViews(
  data: Uint8Array,
  lengthSize: 1 | 2 | 3 | 4,
  codec: 'avc' | 'hevc',
): Array<{ type: number; data: Uint8Array }> {
  const units: Array<{ type: number; data: Uint8Array }> = [];
  let offset = 0;
  while (offset + lengthSize <= data.byteLength) {
    const unitStart = offset;
    let length = 0;
    for (let index = 0; index < lengthSize; index += 1) length = length * 256 + data[offset + index]!;
    offset += lengthSize;
    if (length <= 0 || offset + length > data.byteLength) break;
    const firstByte = data[offset]!;
    units.push({
      type: codec === 'avc' ? firstByte & 31 : (firstByte >>> 1) & 63,
      data: data.subarray(unitStart, offset + length),
    });
    offset += length;
  }
  return units;
}
