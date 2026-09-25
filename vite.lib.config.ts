import { defineConfig } from 'vite';
import path from 'node:path';

const workspaceMpegtsEntry = path.resolve(__dirname, 'packages/mpegts.js/src/mpegts.js');
const workspaceFmp4RemuxerEntry = path.resolve(__dirname, 'packages/fmp4-remuxer/src/index.ts');

export default defineConfig({
  resolve: {
    alias: {
      // 发布构建直接内嵌 workspace fork 源码，不依赖独立的 mpegts.js 产物。
      'mpegts.js': workspaceMpegtsEntry,
      '@hq-video/fmp4-remuxer': workspaceFmp4RemuxerEntry,
    },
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
