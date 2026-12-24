import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const maxBuffer = 1024 ** 3;

/** The output of a git command, or null when git reports a failure. */
export function tryGit(root: string, ...args: string[]): string | null {
  const { status, stdout, error } = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer,
  });
  if (error) throw error;
  return status === 0 ? stdout : null;
}

export function git(root: string, ...args: string[]): string {
  const output = tryGit(root, ...args);
  if (output === null) throw new Error(`git ${args.join(' ')} failed in ${root}`);
  return output;
}

/** The paths printed by a git command that was given `-z`. */
export function gitPaths(root: string, ...args: string[]): string[] {
  return git(root, ...args)
    .split('\0')
    .filter((path) => path !== '');
}

/**
 * The top of the working tree. Written relative to the current folder, not as git spells
 * it, so that it compares with other paths on Windows, where git resolves short names.
 */
export function repoRoot(): string {
  const cwd = process.cwd();
  return resolve(cwd, git(cwd, 'rev-parse', '--show-cdup').trim());
}
