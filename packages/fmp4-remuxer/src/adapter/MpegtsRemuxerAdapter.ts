import { Fmp4Remuxer } from '../core/Fmp4Remuxer.js';
import type {
  DemuxAudioTrack,
  DemuxProducer,
  DemuxVideoTrack,
  InitSegmentCallback,
  MediaSegmentCallback,
  MpegtsRemuxerConfig,
  TrackMetadata,
  TrackType,
} from '../core/types.js';

/** Preserves the callback-oriented MP4Remuxer contract used by MSE Player. */
export class MpegtsRemuxerAdapter {
  private readonly core: Fmp4Remuxer;

  constructor(config: MpegtsRemuxerConfig = {}) {
    this.core = new Fmp4Remuxer(config);
  }

  get onInitSegment(): InitSegmentCallback | null {
    return this.core.onInitSegment;
  }

  set onInitSegment(callback: InitSegmentCallback | null) {
    this.core.onInitSegment = callback;
  }

  get onMediaSegment(): MediaSegmentCallback | null {
    return this.core.onMediaSegment;
  }

  set onMediaSegment(callback: MediaSegmentCallback | null) {
    this.core.onMediaSegment = callback;
  }

  bindDataSource(producer: DemuxProducer): this {
    producer.onDataAvailable = (audioTrack, videoTrack) => {
      this.remux(audioTrack ?? undefined, videoTrack ?? undefined);
    };
    producer.onTrackMetadata = this.onTrackMetadata.bind(this);
    return this;
  }

  remux(audioTrack?: DemuxAudioTrack, videoTrack?: DemuxVideoTrack): void {
    this.core.remux(audioTrack, videoTrack);
  }

  seek(originalDts?: number): void {
    this.core.seek(originalDts);
  }

  insertDiscontinuity(): void {
    this.core.insertDiscontinuity();
  }

  flushStashedSamples(): void {
    this.core.flushStashedSamples();
  }

  getTimestampBase(): number | undefined {
    return this.core.getTimestampBase();
  }

  destroy(): void {
    this.core.destroy();
  }

  private onTrackMetadata(type: TrackType, metadata: TrackMetadata): void {
    this.core.setMetadata(type, metadata);
  }
}
