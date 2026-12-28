import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

export interface Outcome {
  passed: boolean;
  output: string;
}

const tools = {
  eslint: 'node_modules/eslint/bin/eslint.js',
  prettier: 'node_modules/prettier/bin/prettier.cjs',
  tsc: 'node_modules/typescript/bin/tsc',
};

/** Runs an installed tool with this Node, without a shell, so any path is safe to pass. */
export const runTool = (root: string, tool: keyof typeof tools, args: string[]): Outcome =>
  runNode(root, [join(root, tools[tool]), ...args]);

export function runNode(root: string, args: string[]): Outcome {
  const { status, stdout, stderr, error } = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1024 ** 3,
  });
  if (error) throw error;
  return { passed: status === 0, output: `${stdout}${stderr}` };
}

/** Runs this Node several times at once, and waits for all of them. */
export const runNodeAtOnce = (root: string, runs: string[][]): Outcome =>
  runNode(root, [join(import.meta.dirname, 'run-at-once.ts'), JSON.stringify(runs)]);
