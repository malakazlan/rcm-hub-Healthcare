import { resolve } from 'node:path';
import { runTogether, type Program } from './run-together.ts';

// The programs are started and not imported: a tool may not import a package of the product.
const seed: Program = { name: 'seed', args: ['packages/synthetic/src/main.ts'] };
const api: Program = { name: 'api', args: ['apps/api/src/main.ts'] };
const web: Program = {
  name: 'web',
  args: ['apps/web/node_modules/vite/bin/vite.js', 'apps/web', '--configLoader', 'native'],
};

const surroundings = {
  cwd: resolve(import.meta.dirname, '../..'),
  signals: process,
  write: (line: string) => process.stdout.write(line),
};
let result = await runTogether([seed], surroundings);
if (result.status === 0 && !result.stopped) result = await runTogether([api, web], surroundings);
process.exitCode = result.status;
