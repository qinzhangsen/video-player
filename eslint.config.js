import eslint from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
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
    },
  },
);
