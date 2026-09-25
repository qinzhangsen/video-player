declare module 'jmuxer' {
  export interface JMuxerFeedData {
    video?: Uint8Array;
    audio?: Uint8Array;
    duration?: number;
    compositionTimeOffset?: number;
    isLastVideoFrameComplete?: boolean;
  }

  export interface JMuxerOptions {
    node: HTMLVideoElement | string;
    mode?: 'video' | 'audio' | 'both';
    videoCodec?: 'H264' | 'H265';
    flushingTime?: number;
    maxDelay?: number;
    clearBuffer?: boolean;
    fps?: number;
    readFpsFromTrack?: boolean;
    live?: boolean;
    debug?: boolean;
    onReady?: (isReset: boolean, mediaSource: MediaSource) => void;
    onData?: (data: Uint8Array) => void;
    onError?: (error: unknown) => void;
    onUnsupportedCodec?: (codec: string) => void;
    onMissingVideoFrames?: () => void;
  }

  export default class JMuxer {
    constructor(options: JMuxerOptions);
    feed(data: JMuxerFeedData): void;
    reset(): void;
    destroy(): void;
  }
}
