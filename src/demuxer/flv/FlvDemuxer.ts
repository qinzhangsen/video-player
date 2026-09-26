/**
 * 项目层 FLV Demux 适配器。
 *
 * 真正的 FLV/AVC/HEVC/AAC/G.711 解析统一由
 * `@hq-video/fmp4-remuxer` 中的 FlvDemuxer 完成；本类只转换为播放器现有的
 * VideoConfig/VideoPacket/AudioConfig/AudioPacket，避免 Worker 和渲染管线同时迁移。
 */
import {
  FlvDemuxer as PackageFlvDemuxer,
  type AudioTrackConfig,
  type ExternalAudioConfig,
  type ExternalAudioSample,
  type VideoTrackConfig,
} from '@hq-video/fmp4-remuxer/flv';
import { DemuxerEmitter, type IDemuxer } from '../IDemuxer';

export class FlvDemuxer extends DemuxerEmitter implements IDemuxer {
  private core = this.createCore();

  feed(bytes: Uint8Array): void {
    this.core.feed(bytes);
  }

  reset(): void {
    this.core.destroy();
    this.core = this.createCore();
  }

  private createCore(): PackageFlvDemuxer {
    const core = new PackageFlvDemuxer();
    core.on('trackConfig', ({ config }) => {
      if (config.type === 'video') this.emit('videoConfig', toVideoConfig(config));
      else this.emit('audioConfig', toAudioConfig(config));
    });
    core.on('videoSample', (sample) => {
      this.emit('videoPacket', {
        type: 'video',
        codec: sample.codec,
        isKeyFrame: sample.isKeyframe,
        pts: sample.pts,
        dts: sample.dts,
        duration: sample.duration ?? 0,
        data: copyArrayBuffer(sample.data),
      });
    });
    core.on('audioSample', (sample) => {
      this.emit('audioPacket', {
        type: 'audio',
        isKeyFrame: false,
        pts: sample.pts,
        dts: sample.dts,
        duration: sample.duration,
        data: copyArrayBuffer(sample.data),
      });
    });
    core.on('externalAudioConfig', (config) => {
      this.emit('audioConfig', toExternalAudioConfig(config));
    });
    core.on('externalAudioSample', (sample) => {
      this.emit('audioPacket', toExternalAudioPacket(sample));
    });
    core.on('error', (error) => {
      this.emit('error', new Error(`[${error.code}] ${error.message}`));
    });
    return core;
  }
}

function toVideoConfig(config: VideoTrackConfig) {
  return {
    codec: config.codecString,
    description: copyArrayBuffer(config.decoderConfig),
    codedWidth: config.codedWidth,
    codedHeight: config.codedHeight,
    frameRate: config.frameRate,
    lengthSizeMinusOne: config.naluLengthSize - 1,
  };
}

function toAudioConfig(config: AudioTrackConfig) {
  return {
    codec: 'aac' as const,
    sampleRate: config.sampleRate,
    numberOfChannels: config.channelCount,
    description: copyArrayBuffer(config.decoderConfig),
  };
}

function toExternalAudioConfig(config: ExternalAudioConfig) {
  return {
    codec: config.codec,
    sampleRate: config.sampleRate,
    numberOfChannels: config.channelCount,
  };
}

function toExternalAudioPacket(sample: ExternalAudioSample) {
  return {
    type: 'audio' as const,
    isKeyFrame: false as const,
    pts: sample.pts,
    dts: sample.dts,
    duration: sample.duration,
    data: copyArrayBuffer(sample.data),
  };
}

/** Worker 会 transfer 输出 buffer，因此必须复制为独立 ArrayBuffer，不能 detach 核心解析视图。 */
function copyArrayBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}
