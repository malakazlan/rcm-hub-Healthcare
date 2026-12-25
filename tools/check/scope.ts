import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { gitPaths, tryGit } from './git.ts';

export interface Scope {
  everything: boolean;
  /** Every path in the scope, deleted ones included. */
  touched: string[];
  /** The paths of the scope that exist as files. */
  files: string[];
}

// Above this, the paths may not fit on a Windows command line.
const maxListed = 200;

export const repoFiles = (root: string): string[] =>
  existing(root, gitPaths(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'));

export function everything(root: string): Scope {
  const files = repoFiles(root);
  return { everything: true, touched: files, files };
}

/** Files changed since the branch left `origin/main`, uncommitted ones included. */
export function changed(root: string): Scope {
  const base = tryGit(root, 'merge-base', 'origin/main', 'HEAD')?.trim();
  if (base === undefined) {
    console.log('origin/main is not known here: checking everything');
    return everything(root);
  }
  const touched = [
    ...gitPaths(root, 'diff', '-z', '--name-only', '--no-renames', base),
    ...gitPaths(root, 'ls-files', '-z', '--others', '--exclude-standard'),
  ];
  if (touched.length > maxListed) return everything(root);
  return { everything: false, touched, files: existing(root, touched) };
}

function existing(root: string, paths: string[]): string[] {
  return paths.filter((path) => lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile());
}
