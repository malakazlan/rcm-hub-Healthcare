import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { TestContext } from 'node:test';

export const realRoot = resolve(import.meta.dirname, '../../..');

const copied = [
  '.gitattributes',
  '.gitignore',
  '.prettierignore',
  '.prettierrc.json',
  'eslint.config.js',
  'package.json',
  'tools',
  'tsconfig.base.json',
  'tsconfig.json',
  'versions.json',
];

export interface Result {
  code: number | null;
  output: string;
}

export interface ThrowawayRepo {
  dir: string;
  write: (path: string, text: string) => void;
  /** Runs git and returns its result; the caller asserts on the exit code. */
  git: (...args: string[]) => Promise<Result>;
  /** Runs git and throws when it fails. */
  mustGit: (...args: string[]) => string;
  /** Runs a TypeScript file of the repository with Node. */
  node: (script: string, ...args: string[]) => Promise<Result>;
}

/**
 * A repository in a temporary folder, with a bare repository as its `origin`, holding a
 * copy of the real tooling without its tests. It starts on the branch `work/sample`, with
 * the hooks switched on and `files` already on `origin/main`.
 */
export function throwawayRepo(t: TestContext, files: Record<string, string> = {}): ThrowawayRepo {
  // The space in the name is deliberate: paths with spaces must work.
  const parent = mkdtempSync(join(tmpdir(), 'throwaway repo '));
  const dir = join(parent, 'work');
  const modules = join(dir, 'node_modules');
  t.after(() => {
    // The link goes first, so that nothing can delete through it.
    if (existsSync(modules)) unlinkSync(modules);
    rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
  });
  mkdirSync(dir);

  const globalConfig = join(parent, 'gitconfig');
  writeFileSync(globalConfig, '');
  const env = isolatedEnv(globalConfig);

  const mustGit = (...args: string[]): string => {
    const { status, stdout, stderr } = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
    if (status !== 0) throw new Error(`git ${args.join(' ')} failed: ${stderr}`);
    return stdout.trim();
  };
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };

  for (const path of copied) {
    if (!existsSync(join(realRoot, path))) continue;
    cpSync(join(realRoot, path), join(dir, path), {
      recursive: true,
      filter: (source) => !source.endsWith('.test.ts'),
    });
  }
  for (const [path, text] of Object.entries(files)) write(path, text);

  mustGit('init', '--quiet', '--initial-branch=main');
  mustGit('config', 'user.name', 'Test');
  mustGit('config', 'user.email', 'test@example.invalid');
  mustGit('init', '--quiet', '--bare', '--initial-branch=main', '../origin.git');
  mustGit('remote', 'add', 'origin', '../origin.git');
  symlinkSync(join(realRoot, 'node_modules'), modules, 'junction');
  appendFileSync(join(dir, '.git/info/exclude'), 'node_modules\n');
  mustGit('add', '--all');
  mustGit('commit', '--quiet', '--message', 'Base');
  mustGit('push', '--quiet', '--set-upstream', 'origin', 'main');
  mustGit('switch', '--quiet', '--create', 'work/sample');
  mustGit('config', 'core.hooksPath', 'tools/hooks');

  return {
    dir,
    write,
    mustGit,
    git: (...args) => run('git', args, dir, env),
    node: (script, ...args) => run(process.execPath, [script, ...args], dir, env),
  };
}

/** Without the caller's git settings, and without the mark that stops a nested test run. */
function isolatedEnv(globalConfig: string): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(
    ([name]) => !name.startsWith('GIT_') && name !== 'NODE_TEST_CONTEXT',
  );
  return {
    ...Object.fromEntries(inherited),
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Result> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', fail);
    child.on('close', (code) => {
      done({ code, output });
    });
  });
}
