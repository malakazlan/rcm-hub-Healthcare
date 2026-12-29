import { resolve } from 'node:path';
import type { ESLint } from 'eslint';
import { importBoundaries } from './import-boundaries.ts';
import { localTime } from './local-time.ts';
import { logCalls } from './log-calls.ts';
import { readPackages } from './packages.ts';

const root = resolve(import.meta.dirname, '../..');

/** Our own lint rules, loaded by eslint.config.js. */
export const plugin: ESLint.Plugin = {
  rules: {
    'import-boundaries': importBoundaries(root, readPackages(root)),
    'local-time': localTime(root),
    'log-calls': logCalls(root),
  },
};
