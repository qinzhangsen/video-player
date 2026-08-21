/// <reference types="vite/client" />
declare global {
  interface Window {
    MonitorWall: typeof import('./core/MonitorWall').MonitorWall;
  }
}

export {};