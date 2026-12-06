import { getSilentAacFrame } from '../codec/silent-aac.js';
import { concat } from '../mp4/BoxWriter.js';
import { Mp4Generator } from '../mp4/Mp4Generator.js';
import { SegmentInfoIndex } from './SegmentInfoIndex.js';
import type {
  AudioMetadata,
  DemuxAudioSample,
  DemuxAudioTrack,
  DemuxVideoSample,
  DemuxVideoTrack,
  InitSegmentCallback,
  MediaSegmentCallback,
  MediaSegmentInfo,
  Mp4Sample,
  MpegtsRemuxerConfig,
  SampleInfo,
  TrackMetadata,
  TrackType,
  VideoMetadata,
} from './types.js';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

function sampleInfo(
  dts: number,
  pts: number,
  duration: number,
  originalDts: number,
  isSyncPoint: boolean,
  fileposition: number | null = null,
): SampleInfo {
  return { dts, pts, duration, originalDts, isSyncPoint, fileposition };
}

function positiveDuration(value: number, fallback: number): number {
  if (Number.isFinite(value) && value > 0) {
    return Math.max(1, Math.floor(value));
  }
  return Math.max(1, Math.floor(fallback));
}

export class Fmp4Remuxer {
  onInitSegment: InitSegmentCallback | null = null;
  onMediaSegment: MediaSegmentCallback | null = null;

  private readonly isLive: boolean;
  private readonly fillAudioTimestampGap: boolean;
  private dtsBase = -1;
  private dtsBaseInitialized = false;
  private audioDtsBase = Number.POSITIVE_INFINITY;
  private videoDtsBase = Number.POSITIVE_INFINITY;
  private audioNextDts: number | undefined;
  private videoNextDts: number | undefined;
  /** Live MSE segments must begin at an IDR so a reconnect cannot start on P/B frames. */
  private videoStarted = false;
  private audioStashedLastSample: DemuxAudioSample | null = null;
  private videoStashedLastSample: DemuxVideoSample | null = null;
  private audioMetadata: AudioMetadata | null = null;
  private videoMetadata: VideoMetadata | null = null;
  private readonly audioSegments = new SegmentInfoIndex();
  private readonly videoSegments = new SegmentInfoIndex();
  private audioSequenceNumber = 0;
  private videoSequenceNumber = 0;

  constructor(config: MpegtsRemuxerConfig = {}) {
    this.isLive = config.isLive === true;
    this.fillAudioTimestampGap = config.fixAudioTimestampGap !== false;
  }

  setMetadata(type: TrackType, metadata: TrackMetadata): void {
    if (type !== metadata.type) {
      throw new TypeError(`Track metadata type mismatch: ${type} !== ${metadata.type}`);
    }
    this.validateMetadata(metadata);
    if (metadata.type === 'audio') {
      this.audioMetadata = metadata;
    } else {
      this.videoMetadata = metadata;
      if (this.isLive) {
        this.videoStarted = false;
        this.videoStashedLastSample = null;
      }
    }
    if (!this.onInitSegment) {
      throw new Error('Fmp4Remuxer.onInitSegment must be assigned before metadata arrives');
    }
    const data = Mp4Generator.initSegment(metadata);
    this.onInitSegment(type, {
      type,
      data: toArrayBuffer(data),
      codec: metadata.codec,
      container: `${type}/mp4`,
      mediaDuration: metadata.duration,
    });
  }

  remux(audioTrack?: DemuxAudioTrack, videoTrack?: DemuxVideoTrack): void {
    if (!this.onMediaSegment) {
      throw new Error('Fmp4Remuxer.onMediaSegment must be assigned before samples arrive');
    }
    if (!this.dtsBaseInitialized && !this.calculateDtsBase(audioTrack, videoTrack)) {
      return;
    }
    if (videoTrack) {
      this.remuxVideo(videoTrack, false);
    }
    if (audioTrack) {
      this.remuxAudio(audioTrack, false);
    }
  }

  getTimestampBase(): number | undefined {
    return this.dtsBaseInitialized ? this.dtsBase : undefined;
  }

  insertDiscontinuity(): void {
    this.audioNextDts = undefined;
    this.videoNextDts = undefined;
    if (this.isLive) {
      this.videoStarted = false;
      this.videoStashedLastSample = null;
    }
  }

  seek(_originalDts?: number): void {
    this.audioStashedLastSample = null;
    this.videoStashedLastSample = null;
    this.videoStarted = false;
    this.audioSegments.clear();
    this.videoSegments.clear();
  }

  flushStashedSamples(): void {
    const audio = this.audioStashedLastSample;
    const video = this.videoStashedLastSample;
    this.audioStashedLastSample = null;
    this.videoStashedLastSample = null;
    if (video) {
      this.remuxVideo({ type: 'video', id: 1, sequenceNumber: 0, samples: [video], length: video.length }, true);
    }
    if (audio) {
      this.remuxAudio({ type: 'audio', id: 2, sequenceNumber: 0, samples: [audio], length: audio.length }, true);
    }
  }

  destroy(): void {
    this.audioMetadata = null;
    this.videoMetadata = null;
    this.audioStashedLastSample = null;
    this.videoStashedLastSample = null;
    this.audioSegments.clear();
    this.videoSegments.clear();
    this.onInitSegment = null;
    this.onMediaSegment = null;
    this.dtsBase = -1;
    this.dtsBaseInitialized = false;
  }

  private validateMetadata(metadata: TrackMetadata): void {
    if (metadata.type === 'video') {
      const avc = metadata.codec.startsWith('avc1') && metadata.avcc;
      const hevc = metadata.codec.startsWith('hvc1') && metadata.hvcc;
      if (!avc && !hevc) {
        throw new TypeError(`Native remuxer supports only AVC/HVC1 video, got ${metadata.codec}`);
      }
    } else if (!metadata.codec.startsWith('mp4a')) {
      throw new TypeError(`Native remuxer supports only AAC audio, got ${metadata.codec}`);
    }
  }

  private calculateDtsBase(audioTrack?: DemuxAudioTrack, videoTrack?: DemuxVideoTrack): boolean {
    const audioFirst = audioTrack?.samples[0];
    const videoFirst = videoTrack?.samples[0];
    if (audioFirst) {
      this.audioDtsBase = audioFirst.dts;
    }
    if (videoFirst) {
      this.videoDtsBase = videoFirst.dts;
    }
    const base = Math.min(this.audioDtsBase, this.videoDtsBase);
    if (!Number.isFinite(base)) {
      return false;
    }
    this.dtsBase = base;
    this.dtsBaseInitialized = true;
    return true;
  }

  private continuityCorrection(
    firstOriginalDts: number,
    nextDts: number | undefined,
    segments: SegmentInfoIndex,
  ): number {
    if (nextDts !== undefined) {
      return firstOriginalDts - nextDts;
    }
    if (segments.isEmpty) {
      return 0;
    }
    const last = segments.getLastSampleBefore(firstOriginalDts);
    if (!last) {
      return 0;
    }
    let distance = firstOriginalDts - (last.originalDts + last.duration);
    if (distance <= 3) {
      distance = 0;
    }
    const expectedDts = last.dts + last.duration + distance;
    return firstOriginalDts - expectedDts;
  }

  private remuxVideo(track: DemuxVideoTrack, force: boolean): void {
    const metadata = this.videoMetadata;
    if (!metadata || !track.samples.length) {
      return;
    }
    if (this.isLive && !this.videoStarted) {
      const firstKeyframe = track.samples.findIndex((sample) => sample.isKeyframe);
      if (firstKeyframe < 0) {
        // A live connection can begin between IDR frames. Do not append a
        // fragment that the decoder cannot independently start from.
        track.length = 0;
        track.samples.length = 0;
        return;
      }
      if (firstKeyframe > 0) {
        const discarded = track.samples.splice(0, firstKeyframe);
        track.length -= discarded.reduce((total, sample) => total + sample.length, 0);
      }
      this.videoStarted = true;
    }
    if (track.samples.length === 1 && !force) {
      const previous = this.videoStashedLastSample;
      if (previous) {
        // 上一批的尾样本还在等下一帧来推断时长：把本批唯一样本接在它后面，
        // 交给下面的正常流程（本样本成为下一批的 pendingNext），不能丢弃。
        track.samples.unshift(previous);
        track.length += previous.length;
        this.videoStashedLastSample = null;
      } else {
        // 没有可配对的前一帧（含直播首个 IDR）：暂存本样本，等下一批一起发出。
        // 旧实现这里直接 return，会把“单样本批次”整帧丢掉：直播 IO stash 只有
        // 网速的 1/8，大面积运动时单帧就超过 stash 被单独派发，于是持续丢帧，
        // 画面花屏直到下一个 IDR。
        this.videoStashedLastSample = track.samples[0]!;
        track.samples.length = 0;
        track.length = 0;
        return;
      }
    }
    const samples = track.samples.slice();
    let pendingNext: DemuxVideoSample | null = null;
    if (samples.length > 1) {
      pendingNext = samples.pop() ?? null;
    }
    if (this.videoStashedLastSample) {
      samples.unshift(this.videoStashedLastSample);
      this.videoStashedLastSample = null;
    }
    this.videoStashedLastSample = pendingNext;
    if (!samples.length) {
      return;
    }

    const firstOriginalDts = samples[0]!.dts - this.dtsBase;
    const correction = this.continuityCorrection(firstOriginalDts, this.videoNextDts, this.videoSegments);
    const mp4Samples: Mp4Sample[] = [];
    const syncPoints: SampleInfo[] = [];

    samples.forEach((sample, index) => {
      const originalDts = sample.dts - this.dtsBase;
      const dts = originalDts - correction;
      const cts = sample.cts;
      const pts = dts + cts;
      const next = samples[index + 1] ?? (index === samples.length - 1 ? pendingNext : undefined);
      const inferred = next ? next.dts - this.dtsBase - correction - dts : Number.NaN;
      const lastSample = mp4Samples[mp4Samples.length - 1];
      const fallback = lastSample?.duration ?? metadata.refSampleDuration;
      const duration = positiveDuration(inferred, fallback);
      const mp4Sample: Mp4Sample = {
        dts, pts, cts, duration,
        size: sample.length,
        originalDts,
        units: sample.units,
        isKeyframe: sample.isKeyframe,
        flags: {
          isLeading: 0,
          dependsOn: sample.isKeyframe ? 2 : 1,
          isDependedOn: sample.isKeyframe ? 1 : 0,
          hasRedundancy: 0,
          isNonSync: sample.isKeyframe ? 0 : 1,
        },
      };
      mp4Samples.push(mp4Sample);
      if (sample.isKeyframe) {
        syncPoints.push(sampleInfo(dts, pts, duration, sample.dts, true, sample.fileposition ?? null));
      }
    });

    const first = mp4Samples[0]!;
    const last = mp4Samples[mp4Samples.length - 1]!;
    this.videoNextDts = last.dts + last.duration;
    const info: MediaSegmentInfo = {
      beginDts: first.dts,
      endDts: this.videoNextDts,
      beginPts: first.pts,
      endPts: last.pts + last.duration,
      originalBeginDts: first.originalDts,
      originalEndDts: last.originalDts + last.duration,
      syncPoints,
      firstSample: sampleInfo(first.dts, first.pts, first.duration, first.originalDts, first.isKeyframe === true),
      lastSample: sampleInfo(last.dts, last.pts, last.duration, last.originalDts, last.isKeyframe === true),
    };
    if (!this.isLive) {
      this.videoSegments.append(info);
    }
    const payload = concat(...mp4Samples.flatMap((sample) => sample.units?.map((unit) => unit.data) ?? []));
    const moof = Mp4Generator.moof(track.id, ++this.videoSequenceNumber, first.dts, mp4Samples);
    const data = concat(moof, Mp4Generator.mdat(payload));
    track.samples.length = 0;
    track.length = 0;
    track.sequenceNumber = this.videoSequenceNumber;
    this.onMediaSegment?.('video', {
      type: 'video', data: toArrayBuffer(data), sampleCount: mp4Samples.length, info,
    });
  }

  private remuxAudio(track: DemuxAudioTrack, force: boolean): void {
    const metadata = this.audioMetadata;
    if (!metadata || !track.samples.length) {
      return;
    }
    if (track.samples.length === 1 && !force) {
      const previous = this.audioStashedLastSample;
      if (previous) {
        // 同 remuxVideo：单样本批次不能丢，接上上一批的尾样本一起发出。
        track.samples.unshift(previous);
        track.length += previous.length;
        this.audioStashedLastSample = null;
      } else {
        this.audioStashedLastSample = track.samples[0]!;
        track.samples.length = 0;
        track.length = 0;
        return;
      }
    }
    const samples = track.samples.slice();
    let pendingNext: DemuxAudioSample | null = null;
    if (samples.length > 1) {
      pendingNext = samples.pop() ?? null;
    }
    if (this.audioStashedLastSample) {
      samples.unshift(this.audioStashedLastSample);
      this.audioStashedLastSample = null;
    }
    this.audioStashedLastSample = pendingNext;
    if (!samples.length) {
      return;
    }

    const mp4Samples: Mp4Sample[] = [];
    const refDuration = metadata.refSampleDuration;
    for (const sample of samples) {
      const originalDts = sample.dts - this.dtsBase;
      if (originalDts < -0.001) {
        continue;
      }
      const referenceDts = this.audioNextDts ?? originalDts;
      const correction = originalDts - referenceDts;
      if (correction <= -3 * refDuration) {
        continue;
      }
      const dts = Math.floor(referenceDts);
      const duration = positiveDuration(
        Math.floor(referenceDts + refDuration) - dts,
        refDuration,
      );
      mp4Samples.push(this.createAudioSample(sample.unit, dts, duration, originalDts));
      let nextReferenceDts = referenceDts + refDuration;

      if (correction >= 3 * refDuration && this.fillAudioTimestampGap) {
        const frameCount = Math.floor(correction / refDuration);
        const silent = getSilentAacFrame(metadata.originalCodec ?? metadata.codec, metadata.channelCount)
          ?? sample.unit;
        for (let index = 0; index < frameCount; index += 1) {
          const silentDts = Math.floor(nextReferenceDts);
          const silentDuration = positiveDuration(
            Math.floor(nextReferenceDts + refDuration) - silentDts,
            refDuration,
          );
          mp4Samples.push(this.createAudioSample(silent, silentDts, silentDuration, originalDts));
          nextReferenceDts += refDuration;
        }
      }
      this.audioNextDts = nextReferenceDts;
    }

    if (!mp4Samples.length) {
      track.samples.length = 0;
      track.length = 0;
      return;
    }
    const first = mp4Samples[0]!;
    const last = mp4Samples[mp4Samples.length - 1]!;
    const info: MediaSegmentInfo = {
      beginDts: first.dts,
      endDts: last.dts + last.duration,
      beginPts: first.pts,
      endPts: last.pts + last.duration,
      originalBeginDts: first.originalDts,
      originalEndDts: last.originalDts + last.duration,
      syncPoints: [],
      firstSample: sampleInfo(first.dts, first.pts, first.duration, first.originalDts, false),
      lastSample: sampleInfo(last.dts, last.pts, last.duration, last.originalDts, false),
    };
    if (!this.isLive) {
      this.audioSegments.append(info);
    }
    const payload = concat(...mp4Samples.map((sample) => sample.unit!));
    const moof = Mp4Generator.moof(track.id, ++this.audioSequenceNumber, first.dts, mp4Samples);
    const data = concat(moof, Mp4Generator.mdat(payload));
    track.samples.length = 0;
    track.length = 0;
    track.sequenceNumber = this.audioSequenceNumber;
    this.onMediaSegment?.('audio', {
      type: 'audio', data: toArrayBuffer(data), sampleCount: mp4Samples.length, info,
    });
  }

  private createAudioSample(
    unit: Uint8Array,
    dts: number,
    duration: number,
    originalDts: number,
  ): Mp4Sample {
    return {
      dts, pts: dts, cts: 0, duration, size: unit.byteLength, originalDts, unit,
      flags: { isLeading: 0, dependsOn: 1, isDependedOn: 0, hasRedundancy: 0, isNonSync: 0 },
    };
  }
}
