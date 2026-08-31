/// <reference types="vite/client" />
// 全局类型声明：为 Vite 资源和对外暴露的播放器实例提供 TypeScript 支持。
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
