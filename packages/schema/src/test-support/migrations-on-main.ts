import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const folder = 'packages/schema/migrations';

/**
 * The migrations of `main`, as far as the branch has taken it, that the working tree of the
 * repository at `root` no longer holds as they were: changed or removed. What `main` gained
 * since then is not among them: the branch meets it when it takes `main`.
 */
export function changedSinceMain(root: string): string[] {
  requireMain(root);
  const base = tryGit(root, 'merge-base', 'HEAD', 'origin/main')?.trim();
  if (base === undefined) {
    throw new Error(
      'HEAD and origin/main have no commit in common here: fetch their history with `git fetch --unshallow origin`',
    );
  }
  return differing(root, base);
}

/** The migrations that are both on `origin/main` and in the working tree, with other contents. */
export function otherThanOnMain(root: string): string[] {
  requireMain(root);
  return differing(root, 'origin/main').filter((path) => existsSync(join(root, path)));
}

/** The migrations of a commit that the working tree does not hold with the same content. */
const differing = (root: string, commit: string): string[] =>
  git(root, 'ls-tree', '-r', '-z', commit, '--', folder)
    .split('\0')
    .filter((entry) => entry.endsWith('.sql'))
    .flatMap((entry) => {
      // "<mode> blob <hash>", a tab, and the path.
      const [about = '', path = ''] = entry.split('\t');
      const isSame =
        existsSync(join(root, path)) &&
        about.split(' ')[2] === git(root, 'hash-object', '--', path).trim();
      return isSame ? [] : [path];
    });

function requireMain(root: string): void {
  if (tryGit(root, 'rev-parse', '--verify', '--quiet', 'origin/main') === null) {
    throw new Error(
      'origin/main is not known here: fetch it with `git fetch origin main:refs/remotes/origin/main`',
    );
  }
}

function git(root: string, ...args: string[]): string {
  const output = tryGit(root, ...args);
  if (output === null) throw new Error(`git ${args.join(' ')} failed in ${root}`);
  return output;
}

/** The output of a git command in the repository at `root`, or null when git reports a failure. */
function tryGit(root: string, ...args: string[]): string | null {
  // A hook names its own repository in GIT_DIR, which is stronger than the folder.
  const env = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'));
  const { status, stdout, error } = spawnSync('git', ['-C', root, ...args], {
    env: Object.fromEntries(env),
    encoding: 'utf8',
  });
  if (error) throw error;
  return status === 0 ? stdout : null;
}
