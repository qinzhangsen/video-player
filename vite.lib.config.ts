import { defineConfig } from 'vite';
import path from 'node:path';

const workspaceMpegtsEntry = path.resolve(__dirname, 'packages/mpegts.js/dist/mpegts.mjs');

export default defineConfig({
  resolve: {
    alias: {
      // 发布构建必须内嵌 workspace fork，不能回退到 npm 上游包。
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
