import { defineConfig } from 'vite';
import path from 'node:path';

const workspaceMpegtsEntry = path.resolve(__dirname, 'packages/mpegts.js/src/mpegts.ts');
const workspaceFmp4RemuxerSource = path.resolve(__dirname, 'packages/fmp4-remuxer/src');

export default defineConfig({
  resolve: {
    alias: [
      // 发布构建直接内嵌 workspace fork 源码，不依赖独立的 mpegts.js 产物。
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
  define: {
    __VERSION__: JSON.stringify('1.8.2-hq.1'),
  },
  worker: { format: 'es' },
  build: {
    lib: {
      entry: path.resolve(__dirname, 'src/index.ts'),
      name: 'HQVideoPlayer',
      formats: ['es', 'cjs'],
      fileName: (format) => `index.${format === 'es' ? 'js' : 'cjs'}`,
    },
    sourcemap: true,
    target: 'es2022',
  },
});
