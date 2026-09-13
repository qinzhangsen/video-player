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

  interface Window {
    hqVideoPlayer: typeof import('./core/hqVideoPlayer').hqVideoPlayer;
  }
}

declare module '/decoder.js' {
  const factory: (options: {
    locateFile: (file: string) => string;
    print?: (message: string) => void;
    printErr?: (message: string) => void;
  }) => Promise<unknown>;
  export default factory;
}

export {};
