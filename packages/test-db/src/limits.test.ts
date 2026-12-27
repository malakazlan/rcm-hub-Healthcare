import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { until } from './deployed.ts';
import { attempted } from './removal.ts';

const folder = mkdtempSync(join(tmpdir(), 'rcm-limits-'));
const children: ChildProcess[] = [];
after(() => {
  for (const child of children) child.kill('SIGKILL');
  rmSync(folder, { recursive: true, force: true });
});

/** A program that stands for that of the containers, and does this when it is asked. */
function program(name: string, script: string): string {
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return path;
}

/** Starts a program of `test-support`, outside the run of this file, and keeps what it says. */
function started(script: string, words: string[], env: Record<string, string>) {
  const own = { ...process.env };
  delete own.NODE_TEST_CONTEXT;
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, 'test-support', script), ...words],
    { env: { ...own, ...env }, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  children.push(child);
  const heard = { text: '' };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (text: string) => (heard.text += text));
  }
  return { child, heard };
}
const isOver = ({ exitCode, signalCode }: ChildProcess): boolean =>
  exitCode !== null || signalCode !== null;

test(
  'db: a program of the containers that never ends is ended by force, and is named',
  { timeout: 60_000 },
  () => {
    // Its own child holds its output open, as a plugin of the program does.
    const cli = program('never', 'sleep 15 & sleep 15');
    const began = Date.now();
    assert.throws(
      () => attempted(cli, ['compose', '--file=x', 'up', '--detach'], undefined, 1),
      /compose up did not end within 1 s, and was ended by force/,
    );
    assert.ok(Date.now() - began < 10_000, `it took ${String(Date.now() - began)} ms`);
  },
);

test(
  'db: a stop signal ends a test process also when its clean-up fails',
  { timeout: 120_000 },
  async () => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      // It makes what it is asked for, and does not say what is there.
      const cli = program('broken', 'case $2 in ls) echo broken >&2; exit 1 ;; esac');
      const { child, heard } = started('stays.ts', ['clean-up'], { CONTAINER_CLI: cli });
      await until('it is at work', 20, () => heard.text.includes('at work'));
      child.kill(signal);
      await until(`it ends after ${signal}`, 20, () => isOver(child));
      assert.equal(child.exitCode, 1, signal);
      assert.match(heard.text, /not all was removed: broken/, signal);
    }
  },
);

test('db: a suite that forgets its stack ends all the same', { timeout: 60_000 }, async () => {
  const { child, heard } = started('stays.ts', ['forgotten'], {});
  await until('it is at work', 20, () => heard.text.includes('at work'));
  await until('it ends', 20, () => isOver(child));
  assert.equal(child.exitCode, 0, heard.text);
});

test(
  'db: a suite that brings up a stack for a test ends when that test is gone',
  { timeout: 180_000 },
  async () => {
    const { child, heard } = started('cut-stack.ts', [], {});
    await until('the stack is up', 90, () => /^[0-9a-f]{12}$/m.test(heard.text));
    child.stdin.end();
    await until('it ends', 60, () => isOver(child));
    const id = heard.text.trim();
    for (const kind of ['container', 'volume', 'network']) {
      const words = [kind, 'ls', ...(kind === 'container' ? ['--all'] : []), '--quiet'];
      const filter = `--filter=name=${id}`;
      const { stdout } = attempted(process.env.CONTAINER_CLI ?? 'docker', [...words, filter]);
      assert.equal(stdout, '', kind);
    }
  },
);
