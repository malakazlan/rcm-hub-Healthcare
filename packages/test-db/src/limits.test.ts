import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { endOf, hasEnded, until } from './deployed.ts';
import { attempted, forget, made, remove } from './removal.ts';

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
      await until(`it ends after ${signal}`, 20, () => hasEnded(child));
      assert.equal(child.exitCode, 1, signal);
      assert.match(heard.text, /not all was removed: broken/, signal);
    }
  },
);

test(
  'db: a suite that is interrupted ends in its time on a computer with many images',
  { timeout: 120_000 },
  async () => {
    // Docker reads the size of each image that it lists: 400 of them took it 15 seconds. It
    // passes over those that a filter leaves out. One that names no suite leaves out none.
    const cli = program(
      'many-images',
      `[ "$1 $2" = 'image ls' ] || exit 0
all=yes
for word; do
  case $word in
    --filter=reference=*-${'[0-9a-f]'.repeat(12)}*) all= ;;
    --filter=reference=*) exec sleep 30 ;;
  esac
done
[ -z "$all" ] || exec sleep 30`,
    );
    const { child, heard } = started('stays.ts', ['clean-up'], { CONTAINER_CLI: cli });
    await until('it is at work', 20, () => /beside \S+\./.test(heard.text));
    const own = /beside (\S+)\./.exec(heard.text)?.[1] ?? '';
    assert.ok(existsSync(own), heard.text);
    try {
      child.kill('SIGTERM');
      // Then whoever waits for it ends it by force, and what it had still to remove stays.
      await until('it ends', 45, () => hasEnded(child)).catch(() => child.kill('SIGKILL'));
      await endOf(child, 'the suite', 5);
      const { exitCode, signalCode } = child;
      assert.deepEqual([exitCode, signalCode, existsSync(own)], [1, null, false]);
    } finally {
      child.kill('SIGKILL');
      rmSync(own, { recursive: true, force: true });
    }
  },
);

/**
 * Removes one container and one image, within one second, with a program that keeps each as a
 * file and does this when it is asked to remove one. Returns whether each is still there.
 */
function removed(name: string, script: string): { container: boolean; image: boolean } {
  const kept = join(folder, `${name}-kept`);
  mkdirSync(kept);
  const cli = program(
    name,
    `cd '${kept}'; case $2 in ls) if [ -e $1 ]; then cat $1; fi ;; rm) ${script} ;; esac`,
  );
  const suite = made(cli);
  // What a test leaves here is no container: the end of this process has nothing to remove.
  forget(suite);
  for (const kind of ['container', 'image']) {
    writeFileSync(join(kept, kind), `own-${kind}-${suite.id}-1\n`);
  }
  remove([suite], 0, 1);
  return {
    container: existsSync(join(kept, 'container')),
    image: existsSync(join(kept, 'image')),
  };
}

test(
  'db: a clean-up asks for the images of each of its suites, and for no other',
  { timeout: 60_000 },
  () => {
    const asked = join(folder, 'asked');
    const cli = program(
      'asked-for',
      `[ "$1 $2" != 'image ls' ] || printf '%s\\n' "$@" >'${asked}'`,
    );
    const suites = [made(cli), made(cli)];
    for (const suite of suites) forget(suite);
    remove(suites);
    const filters = readFileSync(asked, 'utf8')
      .split('\n')
      .filter((word) => word.startsWith('--filter='));
    const expected = suites.flatMap(({ id }) => [
      `--filter=reference=*-${id}*`,
      `--filter=reference=*-${id}*/*`,
      `--filter=reference=*-${id}*/*/*`,
      `--filter=reference=*/*-${id}*`,
      `--filter=reference=*/*-${id}*/*`,
      `--filter=reference=*/*-${id}*/*/*`,
      `--filter=reference=*/*/*-${id}*`,
      `--filter=reference=*/*/*-${id}*/*`,
      `--filter=reference=*/*/*-${id}*/*/*`,
      `--filter=reference=*/*/*/*-${id}*`,
      `--filter=reference=*/*/*/*-${id}*/*`,
      `--filter=reference=*/*/*/*-${id}*/*/*`,
    ]);
    assert.deepEqual(filters.sort(), expected.sort());
  },
);

const nothing = { container: false, image: false };

test('db: a removal that is slow and takes all with it is no failure', { timeout: 60_000 }, () => {
  // Docker needed longer than all of the time for twenty images, and removed each of them.
  assert.deepEqual(removed('slow', 'if [ $1 = image ]; then sleep 2; fi; rm $1'), nothing);
});

test(
  'db: what is in use for a moment longer has its time after a slow removal as well',
  { timeout: 60_000 },
  () => {
    // Each try takes longer than all of the time, and only the second one removes it.
    const script =
      'if [ $1 = image ]; then sleep 2; if [ ! -e tried ]; then >tried; exit 1; fi; fi; rm $1';
    assert.deepEqual(removed('slow-in-use', script), nothing);
  },
);

test('db: what cannot be removed is a failure that names it', { timeout: 60_000 }, () => {
  const began = Date.now();
  assert.throws(
    () => removed('stays', 'if [ $1 = container ]; then rm $1; fi'),
    /^Error: not all was removed: own-image-[0-9a-f]{12}-1$/,
  );
  const took = Date.now() - began;
  assert.ok(took >= 1000 && took < 20_000, `it took ${String(took)} ms`);
});

test('db: a quiet time longer than the time to remove is no failure', { timeout: 60_000 }, () => {
  const suite = made(program('empty', 'exit 0'));
  forget(suite);
  remove([suite], 2000, 1);
});

test('db: a suite that forgets its stack ends all the same', { timeout: 60_000 }, async () => {
  const { child, heard } = started('stays.ts', ['forgotten'], {});
  await until('it is at work', 20, () => heard.text.includes('at work'));
  await until('it ends', 20, () => hasEnded(child));
  assert.equal(child.exitCode, 0, heard.text);
});

test(
  'db: a suite that brings up a stack for a test ends when that test is gone',
  { timeout: 180_000 },
  async () => {
    const { child, heard } = started('cut-stack.ts', [], {});
    await until('the stack is up', 90, () => /^[0-9a-f]{12}$/m.test(heard.text));
    child.stdin.end();
    await until('it ends', 60, () => hasEnded(child));
    const id = heard.text.trim();
    for (const kind of ['container', 'volume', 'network']) {
      const words = [kind, 'ls', ...(kind === 'container' ? ['--all'] : []), '--quiet'];
      const filter = `--filter=name=${id}`;
      const { stdout } = attempted(process.env.CONTAINER_CLI ?? 'docker', [...words, filter]);
      assert.equal(stdout, '', kind);
    }
  },
);

test(
  'db: the end of a program is waited for once it is over too, and not for ever',
  { timeout: 60_000 },
  async () => {
    const run = (...words: string[]): ChildProcess => {
      const child = spawn('sh', ['-c', ...words], { stdio: 'ignore' });
      children.push(child);
      return child;
    };
    const early = run('exit 3');
    await until('it is over', 10, () => hasEnded(early));
    assert.equal(await endOf(early, 'the early one', 5), 3);
    const cut = run('sleep 60');
    cut.kill('SIGKILL');
    assert.equal(await endOf(cut, 'the one that is cut off', 5), null);

    const deaf = run("trap '' TERM INT; while :; do sleep 1; done");
    await assert.rejects(
      endOf(deaf, 'the deaf one', 1),
      /^Error: the end of the deaf one: not within 1 s$/,
    );
    await until('it is ended by force', 5, () => hasEnded(deaf));
    assert.equal(deaf.signalCode, 'SIGKILL');
  },
);
