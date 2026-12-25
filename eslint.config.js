import eslint from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'docs/.vitepress/dist/**',
      'docs/.vitepress/cache/**',
      'node_modules/**',
      'packages/fmp4-remuxer/dist/**',
      'packages/mse-player/dist/**',
      'packages/mse-player/d.ts/**',
      'public/decoder.js',
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['tests/**/*.{js,mjs,cjs}'],
    languageOptions: {
      // 测试由 Node.js 执行，需要识别 AbortController、setImmediate 等全局变量。
      // 仅对测试目录生效，浏览器源码仍按原来的环境规则检查。
      globals: globals.node,
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.es2022,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
  {
    files: [
      'src/**/*.{ts,tsx}',
      'packages/fmp4-remuxer/src/**/*.ts',
    ],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    files: ['packages/mse-player/src/**/*.ts'],
    rules: {
      // 保留上游运行语义；这些规则需要重排初始化或替换兼容写法。
      '@typescript-eslint/no-require-imports': 'off',
      'no-empty': 'off',
      'no-prototype-builtins': 'off',
      'no-useless-assignment': 'off',
      'no-useless-escape': 'off',
      'prefer-const': 'off',
      'prefer-rest-params': 'off',
      'prefer-spread': 'off',
      // 上游迁移区仍有大量运行时动态字段，按文件逐步移出豁免。
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
  {
    files: [
      'packages/mse-player/src/types.ts',
      'packages/mse-player/src/config.ts',
      'packages/mse-player/src/core/media-info.ts',
      'packages/mse-player/src/core/media-segment-info.ts',
      'packages/mse-player/src/player/player-engine.ts',
      'packages/mse-player/src/player/player-engine-main-thread.ts',
      'packages/mse-player/src/player/player-engine-dedicated-thread.ts',
      'packages/mse-player/src/player/player-engine-worker-cmd-def.ts',
      'packages/mse-player/src/player/player-engine-worker-msg-def.ts',
      'packages/mse-player/src/player/player-engine-worker.ts',
      'packages/mse-player/src/player/mse-player.ts',
      'packages/mse-player/src/player/live-latency-chaser.ts',
      'packages/mse-player/src/player/live-latency-synchronizer.ts',
      'packages/mse-player/src/player/loading-controller.ts',
      'packages/mse-player/src/player/seeking-handler.ts',
      'packages/mse-player/src/player/startup-stall-jumper.ts',
      'packages/mse-player/src/utils/logging-control.ts',
    ],
    rules: {
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { fixStyle: 'inline-type-imports', prefer: 'type-imports' },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
    },
  },
);
