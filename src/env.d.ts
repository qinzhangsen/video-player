/// <reference types="vite/client" />

// MediaStreamTrackGenerator is currently exposed by Chromium/WebCodecs but is
// not included in every TypeScript DOM lib version used by this project.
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
