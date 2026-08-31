/// <reference types="vite/client" />
declare global {
  interface Window {
    MonitorWall: typeof import('./core/MonitorWall').MonitorWall;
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
