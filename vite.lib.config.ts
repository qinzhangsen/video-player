import { defineConfig } from 'vite';
import path from 'node:path';

const workspaceMpegtsEntry = path.resolve(__dirname, 'packages/mpegts.js/src/mpegts.js');

export default defineConfig({
  resolve: {
    alias: {
      // 发布构建直接内嵌 workspace fork 源码，不依赖独立的 mpegts.js 产物。
      'mpegts.js': workspaceMpegtsEntry,
      '@core': path.resolve(__dirname, 'src/core'),
      '@transport': path.resolve(__dirname, 'src/transport'),
      '@demuxer': path.resolve(__dirname, 'src/demuxer'),
      '@decoder': path.resolve(__dirname, 'src/decoder'),
      '@renderer': path.resolve(__dirname, 'src/renderer'),
      '@codec': path.resolve(__dirname, 'src/codec'),
      '@shared': path.resolve(__dirname, 'src/shared'),
      '@ui': path.resolve(__dirname, 'src/ui'),
      '@workers': path.resolve(__dirname, 'src/workers'),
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
    rollupOptions: {
      output: {
        assetFileNames: (asset) => asset.name === 'style.css' ? 'style.css' : 'assets/[name]-[hash][extname]',
      },
    },
  },
});
