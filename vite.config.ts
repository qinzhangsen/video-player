import { defineConfig } from 'vite';
import path from 'node:path';

const workspaceMsePlayerEntry = path.resolve(__dirname, 'packages/mse-player/src/mse-player.ts');
const workspaceFmp4RemuxerSource = path.resolve(__dirname, 'packages/fmp4-remuxer/src');

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  resolve: {
    alias: [
      // 直接把 workspace MSE Player 源码纳入主包，避免先生成独立产物。
      { find: /^@hq-video\/mse-player$/, replacement: workspaceMsePlayerEntry },
      {
        find: /^@hq-video\/fmp4-remuxer(?:\/(flv|remux|mpegts))?$/,
        replacement: `${workspaceFmp4RemuxerSource}/$1`,
        customResolver(source, importer, options) {
          const resolvedSource = source.endsWith('/') ? `${source}index.ts` : `${source}.ts`;
          return this.resolve(resolvedSource, importer, { ...options, skipSelf: true });
        },
      },
    ],
  },
  optimizeDeps: {
    esbuildOptions: {
      target: 'chrome86',
    },
    // fork 由当前 Vite 构建，避免被依赖预构建成另一份副本。
    exclude: [
      '@hq-video/mse-player',
      '@hq-video/fmp4-remuxer',
      '@hq-video/fmp4-remuxer/flv',
      '@hq-video/fmp4-remuxer/remux',
      '@hq-video/fmp4-remuxer/mpegts',
    ],
  },
  define: {
    __VERSION__: JSON.stringify('0.1.0'),
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'chrome86',
    sourcemap: true,
  },
  server: {
    port: 5173,
    host: '0.0.0.0',
    headers: isolationHeaders,
  },
  preview: {
    headers: isolationHeaders,
  },
});
