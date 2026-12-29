import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';
import { plugin as rcm } from './tools/lint/plugin.ts';

export default defineConfig(
  js.configs.recommended,
  {
    plugins: { rcm },
    rules: {
      'rcm/import-boundaries': 'error',
      'rcm/local-time': 'error',
      'rcm/log-calls': 'error',
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        { allowForKnownSafeCalls: [{ from: 'package', package: 'node:test', name: 'test' }] },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Decorator',
          message:
            'Node runs our sources by removing types and cannot run decorators: call the function directly instead.',
        },
      ],
    },
  },
);
