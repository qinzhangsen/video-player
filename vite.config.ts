import { defineConfig } from 'vite';
import path from 'node:path';

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  resolve: {
    alias: {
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