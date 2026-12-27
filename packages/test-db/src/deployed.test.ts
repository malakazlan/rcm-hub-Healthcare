import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { containers, until } from './deployed.ts';
import { image } from './image.ts';

const one = containers('rcm-app');
const other = containers('rcm-app');
after(() => {
  one.removeAll();
  other.removeAll();
});

test('db: two suites that build the same image at a time do not take it from each other', () => {
  const folder = one.makeFolder();
  writeFileSync(join(folder, 'Dockerfile'), `FROM ${image}\nLABEL built=here\n`);
  const isThere = (built: string): boolean =>
    one.attempted(['image', 'inspect', built]).status === 0;

  const first = one.buildImage('sample', folder);
  const second = other.buildImage('sample', folder);
  assert.ok(isThere(first), 'the second build took the first away');
  one.removeAll();
  assert.ok(isThere(second), 'the end of the first suite took the second away');
  other.removeAll();
  assert.ok(!isThere(first) && !isThere(second), 'an image is left');
});

/** All that is there under a name with this beginning, running or not. */
const leftOf = (prefix: string): string[] => [
  ...[
    ['ps', '--all', '--format={{.Names}}'],
    ['volume', 'ls', '--format={{.Name}}'],
    ['network', 'ls', '--format={{.Name}}'],
    ['image', 'ls', '--format={{.Repository}}'],
  ].flatMap((list) =>
    one
      .run(list)
      .split('\n')
      .filter((name) => name.startsWith(prefix)),
  ),
  ...readdirSync(tmpdir()).filter((name) => name.startsWith(prefix)),
];

test('db: a suite that is interrupted leaves nothing of its deployment', async () => {
  // Without the mark of this run, with which the runner inside would run nothing.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name !== 'NODE_TEST_CONTEXT'),
  );
  const left: Record<string, string[]> = {};
  for (const [how, interrupt] of [
    ['SIGINT to all', (runner: number) => process.kill(-runner, 'SIGINT')],
    ['SIGTERM to all', (runner: number) => process.kill(-runner, 'SIGTERM')],
    [
      'both, again and again, to all',
      async (runner: number) => {
        // They come while it removes what it made, and cut off the programs that do it.
        for (const signal of ['SIGINT', 'SIGTERM', 'SIGINT', 'SIGTERM', 'SIGINT', 'SIGTERM']) {
          try {
            process.kill(-runner, signal);
          } catch {
            return; // All of them have ended.
          }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      },
    ],
    ['the runner alone, by force', (runner: number) => process.kill(runner, 'SIGKILL')],
  ] as const) {
    const prefix = `rcm-app-cut-${randomBytes(4).toString('hex')}`;
    // Its own group, as a terminal gives one to a command.
    const runner = spawn(
      process.execPath,
      ['--test', join(import.meta.dirname, 'test-support/interrupted.ts')],
      { env: { ...env, TEST_PREFIX: prefix }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    runner.stdout.resume();
    runner.stderr.resume();
    const ended = once(runner, 'exit');
    try {
      const { pid } = runner;
      assert.ok(pid !== undefined);
      await until(
        'the deployment runs',
        60,
        () => one.run(['ps', '--quiet', `--filter=name=${prefix}-last`]) !== '',
      );
      await interrupt(pid);
      await ended;
      await until('nothing is left', 20, () => leftOf(prefix).length === 0).catch(() => undefined);
      left[how] = leftOf(prefix);
    } finally {
      const { pid } = runner;
      try {
        if (pid !== undefined) process.kill(-pid, 'SIGKILL');
      } catch {
        // It has ended.
      }
      removeAll(prefix);
    }
  }
  assert.deepEqual(left, {
    'SIGINT to all': [],
    'SIGTERM to all': [],
    'both, again and again, to all': [],
    'the runner alone, by force': [],
  });
});

test('db: what is in use for a moment longer is removed all the same', () => {
  const suite = containers('rcm-app');
  const volume = suite.makeVolume('used');
  // Not of the suite that ends, and gone by itself after two seconds.
  one.run(['run', '--detach', '--rm', `--volume=${volume}:/data`, image, 'sleep', '2']);
  assert.notEqual(one.attempted(['volume', 'rm', volume]).status, 0);
  suite.removeAll();
  assert.notEqual(one.attempted(['volume', 'inspect', volume]).status, 0);
});

test('db: what is gone already is not waited for', () => {
  const suite = containers('rcm-app');
  one.run(['network', 'rm', suite.makeNetwork()]);
  const began = Date.now();
  suite.removeAll();
  // It tries again for five seconds when a removal did not end well.
  assert.ok(Date.now() - began < 4000, 'the removal was tried again');
});

test('db: a container of a suite ends by itself after a time, for a suite that was ended by force', async () => {
  const lives = (container: string): string =>
    one.run(['inspect', '--format={{json .Config.Entrypoint}} {{json .Config.Cmd}}', container]);
  const long = one.start('long', [], image, 'sleep', '300');
  assert.match(lives(long), /^\["timeout"\] \[.*"900","sleep","300"\]\n$/);

  // One that is told no command runs that of its image, and is held to the time as well.
  const folder = one.makeFolder();
  writeFileSync(join(folder, 'Dockerfile'), `FROM ${image}\nCMD ["sleep", "301"]\n`);
  const brief = containers('rcm-app', 2);
  try {
    const short = brief.start('short', [], one.buildImage('sleeper', folder));
    assert.match(lives(short), /"2","sleep","301"\]\n$/);
    await until('it ends', 20, () => brief.exitOf(short) === 'exited 124');
    const cut = brief.once([], image, ['sleep', '300']);
    assert.equal(cut.status, 124);
  } finally {
    brief.removeAll();
  }

  // Told to stop, the program inside hears it once, and its own end is that of the container.
  const told = one.start(
    'told',
    [],
    image,
    'sh',
    '-c',
    "trap 'echo told; exit 7' TERM; echo waits; while :; do sleep 0.1; done",
  );
  await until('it waits', 10, () => one.logOf(told).includes('waits'));
  one.run(['kill', '--signal=TERM', told]);
  await until('it ends', 10, () => one.exitOf(told).startsWith('exited'));
  assert.equal(one.exitOf(told), 'exited 7');
  assert.equal(one.logOf(told), 'waits\ntold\n');
});

test('db: a container runs as it is deployed for one piece of work, and is gone after it', async () => {
  const isThere = (name: string): boolean => one.attempted(['inspect', name]).status === 0;
  // The first process of a container, which hears a signal only if it listens for it. This
  // image is told to stop by an interrupt.
  const listens = "trap 'echo told; exit 7' INT; echo $$; while :; do sleep 0.1; done";
  let name = '';
  const { status, seconds, log } = await one.asDeployed(
    'deployed',
    [],
    image,
    ['sh', '-c', listens],
    async (container) => {
      name = container;
      await until('it listens', 10, () => one.logOf(container).includes('1'));
    },
  );
  assert.deepEqual([status, log], [7, '1\ntold\n']);
  assert.ok(seconds < 10);
  assert.ok(!isThere(name));

  // Work that fails takes it away at once, though it hears nothing.
  const failed = one.asDeployed('deaf', [], image, ['sleep', '300'], (container) => {
    name = container;
    assert.ok(isThere(container));
    return Promise.reject(new Error('the work failed'));
  });
  await assert.rejects(failed, /the work failed/);
  assert.ok(!isThere(name));

  // One that ends by itself has not been stopped, and what it said is told.
  await assert.rejects(
    one.asDeployed(
      'brief',
      [],
      image,
      ['sh', '-c', 'echo why; exit 3'],
      () => new Promise(() => undefined),
    ),
    /ended by itself with 3: why/,
  );
});

/** For a test that failed: what it left goes, by the names that this file gave. */
function removeAll(prefix: string): void {
  for (const [kind, format] of [
    ['container', '{{.Names}}'],
    ['volume', '{{.Name}}'],
    ['network', '{{.Name}}'],
    ['image', '{{.Repository}}:{{.Tag}}'],
  ] as const) {
    const all = kind === 'container' ? ['--all'] : [];
    const names = one.run([kind, 'ls', ...all, `--format=${format}`]).split('\n');
    for (const name of names.filter((found) => found.startsWith(prefix))) {
      one.attempted([kind, 'rm', ...(kind === 'network' ? [] : ['--force']), name]);
    }
  }
}
