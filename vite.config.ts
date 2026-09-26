import { defineConfig } from 'vite';
import path from 'node:path';

const workspaceMpegtsEntry = path.resolve(__dirname, 'packages/mpegts.js/src/mpegts.ts');
const workspaceFmp4RemuxerSource = path.resolve(__dirname, 'packages/fmp4-remuxer/src');

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  resolve: {
    alias: [
      // 直接把 workspace fork 源码纳入主包，避免先生成独立 mpegts.js 产物。
      { find: /^mpegts\.js$/, replacement: workspaceMpegtsEntry },
      {
        find: /^@hq-video\/fmp4-remuxer(?:\/(flv|ts|remux|mpegts))?$/,
        replacement: `${workspaceFmp4RemuxerSource}/$1`,
        customResolver(source, importer, options) {
          const resolvedSource = source.endsWith('/') ? `${source}index.ts` : `${source}.ts`;
          return this.resolve(resolvedSource, importer, { ...options, skipSelf: true });
        },
      },
    ],
  },
  optimizeDeps: {
    // fork 由当前 Vite 构建，避免被依赖预构建成另一份副本。
    exclude: [
      'mpegts.js',
      '@hq-video/fmp4-remuxer',
      '@hq-video/fmp4-remuxer/flv',
      '@hq-video/fmp4-remuxer/ts',
      '@hq-video/fmp4-remuxer/remux',
      '@hq-video/fmp4-remuxer/mpegts',
    ],
  },
  define: {
    __VERSION__: JSON.stringify('1.8.2-hq.1'),
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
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
