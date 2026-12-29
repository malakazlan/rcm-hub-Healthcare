import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { changedSinceMain, otherThanOnMain } from './test-support/migrations-on-main.ts';

const folder = 'packages/schema/migrations';
const first = `${folder}/20260101000000_first.sql`;
const second = `${folder}/20260102000000_second.sql`;
const later = `${folder}/20260103000000_later.sql`;

interface Scratch {
  dir: string;
  git: (...args: string[]) => void;
  /** Writes a file and commits it. */
  commit: (path: string, text: string) => void;
}

/**
 * A repository in a temporary folder, on the branch `work`, with two migrations on its `main`.
 * Its `origin/main` is a reference it holds itself: nothing is fetched or pushed.
 */
function scratchRepo(t: TestContext): Scratch {
  const dir = mkdtempSync(join(tmpdir(), 'rcm-migrations-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  // A hook that runs the tests names its own repository in GIT_DIR, which is stronger than -C.
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'));
  const env = {
    ...Object.fromEntries(inherited),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args: string[]): void => {
    execFileSync('git', ['-C', dir, ...args], { env, stdio: 'pipe' });
  };
  const commit = (path: string, text: string): void => {
    writeFileSync(join(dir, path), text);
    git('add', '--all');
    git('commit', '--quiet', '--message', 'Change');
  };
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  mkdirSync(join(dir, folder), { recursive: true });
  commit(first, 'select 1;\n');
  commit(second, 'select 2;\n');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('switch', '--quiet', '--create', 'work');
  return { dir, git, commit };
}

/** `origin/main` gains a migration that the branch `work` has not taken. */
function mainGoesOn({ git, commit }: Scratch): void {
  git('switch', '--quiet', 'main');
  commit(later, 'select 3;\n');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('switch', '--quiet', 'work');
}

test('migrations: a branch behind a main with a new migration has changed nothing [ADR-041]', (t) => {
  const repo = scratchRepo(t);
  mainGoesOn(repo);
  assert.deepEqual(changedSinceMain(repo.dir), []);
  assert.deepEqual(otherThanOnMain(repo.dir), []);

  // Once the branch has taken it, it is as protected as the others.
  repo.git('merge', '--quiet', 'origin/main');
  assert.deepEqual(changedSinceMain(repo.dir), []);
  rmSync(join(repo.dir, later));
  assert.deepEqual(changedSinceMain(repo.dir), [later]);
});

test('migrations: a changed file of what the branch took of main is found [ADR-041]', (t) => {
  const repo = scratchRepo(t);
  mainGoesOn(repo);
  // Not committed yet, and then committed.
  writeFileSync(join(repo.dir, first), 'select 10;\n');
  assert.deepEqual(changedSinceMain(repo.dir), [first]);
  repo.commit(first, 'select 11;\n');
  assert.deepEqual(changedSinceMain(repo.dir), [first]);
});

test('migrations: a removed file of what the branch took of main is found [ADR-041]', (t) => {
  const repo = scratchRepo(t);
  mainGoesOn(repo);
  repo.git('rm', '--quiet', second);
  repo.git('commit', '--quiet', '--message', 'Remove');
  assert.deepEqual(changedSinceMain(repo.dir), [second]);
  assert.deepEqual(otherThanOnMain(repo.dir), [], 'the other test looks at files that are here');
});

test('migrations: another content under the name of a file main gained later is found [ADR-041]', (t) => {
  const repo = scratchRepo(t);
  mainGoesOn(repo);
  repo.commit(later, 'select 30;\n');
  assert.deepEqual(changedSinceMain(repo.dir), [], 'it is not of the merge base');
  assert.deepEqual(otherThanOnMain(repo.dir), [later]);
  repo.commit(later, 'select 3;\n');
  assert.deepEqual(otherThanOnMain(repo.dir), []);
});

test('migrations: on main itself, and ahead of it, every file of main is looked at [ADR-041]', (t) => {
  const repo = scratchRepo(t);
  repo.git('switch', '--quiet', 'main');
  assert.deepEqual(changedSinceMain(repo.dir), []);
  repo.commit(later, 'select 3;\n');
  assert.deepEqual(changedSinceMain(repo.dir), []);
  repo.commit(first, 'select 10;\n');
  repo.git('rm', '--quiet', second);
  assert.deepEqual(changedSinceMain(repo.dir), [first, second]);
  assert.deepEqual(otherThanOnMain(repo.dir), [first]);
});

test('migrations: without a commit in common with main the comparison fails and says what to fetch [ADR-041]', (t) => {
  const repo = scratchRepo(t);
  // As in a shallow clone: both ends are there, and not where they meet.
  repo.git('switch', '--quiet', '--orphan', 'alone');
  mkdirSync(join(repo.dir, folder), { recursive: true });
  // With the text of main it would be main's own first commit: made in the same second, the same hash.
  repo.commit(first, 'select 10;\n');
  assert.throws(() => changedSinceMain(repo.dir), {
    message:
      'HEAD and origin/main have no commit in common here: fetch their history with `git fetch --unshallow origin`',
  });
});

test('migrations: without origin/main both comparisons fail and say what to fetch [ADR-041]', (t) => {
  const repo = scratchRepo(t);
  repo.git('update-ref', '-d', 'refs/remotes/origin/main');
  const said = {
    message:
      'origin/main is not known here: fetch it with `git fetch origin main:refs/remotes/origin/main`',
  };
  assert.throws(() => changedSinceMain(repo.dir), said);
  assert.throws(() => otherThanOnMain(repo.dir), said);
});
