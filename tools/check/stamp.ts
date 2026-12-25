import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { git } from './git.ts';

/** The stamp holds the tree of the last commit that passed `check` with nothing uncommitted. */
const stampPath = (root: string): string =>
  resolve(root, git(root, 'rev-parse', '--git-path', 'check-passed').trim());

export const treeOf = (root: string, commit: string): string =>
  git(root, 'rev-parse', '--verify', `${commit}^{tree}`).trim();

/** The tree of HEAD, or null when something is uncommitted and HEAD is not what is checked. */
export const cleanTree = (root: string): string | null =>
  git(root, 'status', '--porcelain') === '' ? treeOf(root, 'HEAD') : null;

export const writeStamp = (root: string, tree: string): void => {
  writeFileSync(stampPath(root), `${tree}\n`);
};

export const isStamped = (root: string, tree: string): boolean =>
  existsSync(stampPath(root)) && readFileSync(stampPath(root), 'utf8').trim() === tree;
