import { defineConfig } from 'vite';
import path from 'node:path';

const workspaceMsePlayerEntry = path.resolve(__dirname, 'packages/mse-player/src/mse-player.ts');
const workspaceFmp4RemuxerSource = path.resolve(__dirname, 'packages/fmp4-remuxer/src');

export default defineConfig({
  resolve: {
    alias: [
      // 发布构建直接内嵌 workspace MSE Player 源码，不依赖独立产物。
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
  define: {
    __VERSION__: JSON.stringify('0.1.0'),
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
    // Keep the published library compatible with the application bundle.
    target: 'chrome86',
  },
});
