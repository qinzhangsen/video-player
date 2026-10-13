/// <reference types="vite/client" />

// MediaStreamTrackGenerator 当前由 Chromium/WebCodecs 暴露，
// 但项目使用的部分 TypeScript DOM 库版本尚未包含它。
declare global {
  interface MediaStreamTrackGeneratorInit {
    kind: 'audio' | 'video';
  }

  interface MediaStreamTrackGenerator extends MediaStreamTrack {
    readonly writable: WritableStream<VideoFrame>;
    stop(): void;
  }

  var MediaStreamTrackGenerator: {
    prototype: MediaStreamTrackGenerator;
    new (init: MediaStreamTrackGeneratorInit): MediaStreamTrackGenerator;
  };
}

declare module '/decoder.js' {
  const factory: (options: {
    locateFile: (file: string) => string;
    print?: (message: string) => void;
    printErr?: (message: string) => void;
  }) => Promise<unknown>;
  export default factory;
}

declare module '@hq-video/fmp4-remuxer/flv' {
  export interface VideoTrackConfig {
    type: 'video';
    codecString: string;
    codedWidth: number;
    codedHeight: number;
    frameRate: number;
    decoderConfig: Uint8Array;
    naluLengthSize: 1 | 2 | 3 | 4;
  }

  export interface AudioTrackConfig {
    type: 'audio';
    sampleRate: number;
    channelCount: number;
    decoderConfig: Uint8Array;
  }

  export interface ExternalAudioConfig {
    codec: 'pcma' | 'pcmu';
    sampleRate: number;
    channelCount: number;
  }

  export interface ExternalAudioSample {
    pts: number;
    dts: number;
    duration: number;
    data: Uint8Array;
  }

  interface TrackConfigEvent {
    config: VideoTrackConfig | AudioTrackConfig;
  }

  interface VideoSample {
    codec: 'avc' | 'hevc';
    isKeyframe: boolean;
    pts: number;
    dts: number;
    duration?: number;
    data: Uint8Array;
  }

  interface AudioSample {
    pts: number;
    dts: number;
    duration: number;
    data: Uint8Array;
  }

  interface DemuxError {
    code: string;
    message: string;
  }

  export class FlvDemuxer {
    on(event: 'trackConfig', listener: (payload: TrackConfigEvent) => void): () => void;
    on(event: 'videoSample', listener: (payload: VideoSample) => void): () => void;
    on(event: 'audioSample', listener: (payload: AudioSample) => void): () => void;
    on(event: 'externalAudioConfig', listener: (payload: ExternalAudioConfig) => void): () => void;
    on(event: 'externalAudioSample', listener: (payload: ExternalAudioSample) => void): () => void;
    on(event: 'error', listener: (payload: DemuxError) => void): () => void;
    feed(data: Uint8Array): void;
    destroy(): void;
  }
}

export {};
