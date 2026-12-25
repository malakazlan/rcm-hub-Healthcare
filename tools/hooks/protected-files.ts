import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, tryGit } from '../check/git.ts';

const generatedList = 'tools/structure/generated.json';

/** The generators of `generated.json`, by the path each one writes. */
function generatorOf(root: string, path: string): string | undefined {
  const list = JSON.parse(readFileSync(join(root, generatedList), 'utf8')) as Record<
    string,
    string
  >;
  return new Map(Object.entries(list)).get(path);
}

/** What to say about an edit of a generated file; null when the path is not one. */
export function generatedRefusal(root: string, path: string): string | null {
  const generator = generatorOf(root, path);
  if (generator !== undefined) {
    return `${path} is generated: change its source, run \`node ${generator}\`, and stage the result`;
  }
  if (/\.generated\.[^/]*$/.test(path)) {
    return `${path} is named as generated but has no generator: add it with its generator to ${generatedList}, or rename it`;
  }
  return null;
}

/** What to say about an edit of a migration that is on main; null when the path is not one. */
export function migrationRefusal(root: string, path: string): string | null {
  // The files that run. The list of exceptions beside them is read by the check alone.
  const isMigration = /(^|\/)migrations\/[^/]+\.sql$/.test(path);
  if (!isMigration || blobOnMain(root, path) === null) return null;
  return `${path} is on main and may have run: restore it and write a new migration instead`;
}

/** True when the staged migration is the one on main, as after a merge from main. */
export const isSameAsOnMain = (root: string, path: string): boolean =>
  stagedBlob(root, path) === blobOnMain(root, path);

/** Runs the generator, compares its result with what is staged, and puts the file back. */
export function isStagedAsGenerated(root: string, path: string): boolean {
  const generator = generatorOf(root, path);
  if (generator === undefined) return false;
  const file = join(root, path);
  const before = existsSync(file) ? readFileSync(file) : null;
  try {
    const { status } = spawnSync(process.execPath, [generator], { cwd: root });
    return (
      status === 0 &&
      existsSync(file) &&
      git(root, 'hash-object', '--', path).trim() === stagedBlob(root, path)
    );
  } finally {
    if (before === null) rmSync(file, { force: true });
    else writeFileSync(file, before);
  }
}

const blobOnMain = (root: string, path: string): string | null =>
  tryGit(root, 'rev-parse', '--verify', '--quiet', `origin/main:${path}`)?.trim() ?? null;

const stagedBlob = (root: string, path: string): string | null =>
  tryGit(root, 'rev-parse', '--verify', '--quiet', `:${path}`)?.trim() ?? null;
