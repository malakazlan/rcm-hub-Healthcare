import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { containers, endOf, until } from './deployed.ts';
import { image } from './image.ts';
import { keptContexts, writeSizedContext } from './test-support/kept-contexts.ts';

/** Many times what a test here takes, so that one that is stuck is ended and named. */
const limit = { timeout: 600_000 };
/** With the time that each of the eight suites that are cut off may take on a busy machine. */
const limitOfCut = { timeout: 1_800_000 };
const one = containers('rcm-app');
const other = containers('rcm-app');
after(() => {
  one.removeAll();
  other.removeAll();
});

test(
  'db: two suites that build the same image at a time do not take it from each other',
  limit,
  () => {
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
  },
);

test('db: an image goes with its suite wherever its name holds that of the suite', limit, () => {
  const suite = containers('rcm-app');
  const folder = suite.makeFolder();
  writeFileSync(join(folder, 'Dockerfile'), 'FROM scratch\nLABEL built=here\n');
  const built = suite.buildImage('sample', folder);
  const names = [
    suite.madeName('plain'),
    `${suite.madeName('tagged')}:one`,
    `own/${suite.madeName('second')}:one`,
    `127.0.0.1:5000/own/${suite.madeName('third')}:one`,
    `127.0.0.1:5000/own/deeper/${suite.madeName('fourth')}:one`,
    `${suite.madeName('above')}/application:one`,
    `127.0.0.1:5000/own/deeper/${suite.madeName('above')}/of/application:one`,
  ];
  const other = `own/${one.madeName('stays')}:one`;
  const there = (): string[] =>
    [...names, other].filter((name) => one.attempted(['image', 'inspect', name]).status === 0);
  try {
    for (const name of [...names, other]) one.run(['tag', built, name]);
    assert.deepEqual(there(), [...names, other]);
    suite.removeAll();
    assert.deepEqual(there(), [other]);
  } finally {
    one.attempted(['image', 'rm', '--force', ...names, other]);
  }
});

test(
  'db: an image that is built again and again leaves no context in the build cache each time',
  limit,
  () => {
    const bytes = 3_000_000;
    const before = keptContexts(one, bytes);
    const builds = 5;
    for (let count = 0; count < builds; count += 1) {
      // As every run does: from a folder that is new.
      const folder = one.makeFolder();
      writeSizedContext(folder, bytes);
      one.buildImage('sized', folder);
    }
    const after = keptContexts(one, bytes);
    assert.notEqual(after.length, 0, 'the contexts were not found');
    // The first build ever leaves one, and so does one that comes while another run of this
    // test on this computer holds that. The builds of one run come one after another.
    const added = after.filter((id) => !before.includes(id));
    assert.ok(added.length <= 2, `${String(builds)} builds left ${String(added.length)}`);
  },
);

test(
  'db: a context that changed gives another image, though its name and its sizes are the same',
  limit,
  () => {
    const builtWith = (word: string): string => {
      const folder = one.makeFolder();
      writeFileSync(join(folder, 'Dockerfile'), `FROM scratch\nLABEL word=${word}\n`);
      const built = one.buildImage('sample', folder);
      return one.run(['image', 'inspect', '--format={{.Config.Labels.word}}', built]).trim();
    };
    assert.deepEqual(['one', 'two', 'one'].map(builtWith), ['one', 'two', 'one']);
  },
);

/** The images under a name with this beginning alone: a list of all of them takes long. */
const imagesOf = (prefix: string): string => `--filter=reference=${prefix}*`;

/** All that is there under a name with this beginning, running or not. */
const leftOf = (prefix: string): string[] => [
  ...[
    ['ps', '--all', '--format={{.Names}}'],
    ['volume', 'ls', '--format={{.Name}}'],
    ['network', 'ls', '--format={{.Name}}'],
    ['image', 'ls', imagesOf(prefix), '--format={{.Repository}}'],
  ].flatMap((list) =>
    one
      .run(list)
      .split('\n')
      .filter((name) => name.startsWith(prefix)),
  ),
  ...readdirSync(tmpdir()).filter((name) => name.startsWith(prefix)),
];

test('db: what a suite that was ended by force left is removed by its test', limit, () => {
  const prefix = `rcm-app-cut-${randomBytes(4).toString('hex')}`;
  const suite = containers(prefix);
  try {
    const folder = suite.makeFolder();
    writeFileSync(join(folder, 'Dockerfile'), `FROM scratch\nLABEL built=here\n`);
    suite.buildImage('sample', folder);
    suite.makeVolume('data');
    suite.makeNetwork();
    // Two folders, an image, a volume and a network.
    assert.equal(leftOf(prefix).length, 5);
    removeAll(prefix);
    assert.deepEqual(leftOf(prefix), []);
  } finally {
    suite.removeAll();
  }
});

test('db: a suite that is interrupted leaves nothing of its deployment', limit, async () => {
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
    try {
      const { pid } = runner;
      assert.ok(pid !== undefined);
      await until(
        'the deployment runs',
        60,
        () => one.run(['ps', '--quiet', `--filter=name=${prefix}-last`]) !== '',
      );
      const there = leftOf(prefix);
      assert.ok(
        there.some((name) => name.startsWith(`${prefix}-sample-`)),
        'its image was not found',
      );
      await interrupt(pid);
      await endOf(runner, 'the suite that is interrupted', 90);
      await until('nothing is left', 60, () => leftOf(prefix).length === 0).catch(() => undefined);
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

/** Whether a process of a group is there. */
function isRunning(group: number): boolean {
  try {
    return process.kill(-group, 0);
  } catch {
    return false;
  }
}

/**
 * Stands before the program of the containers. What it is told to make appears a second
 * after the clean-up first looked for it, out of the reach of the signals to those who asked:
 * so does Docker, when the program that asked it for a container is cut off. Such a container
 * is there and never starts, so neither its time limit nor `--rm` takes it away.
 */
const late = `#!/bin/sh
case "$1 $2" in
  run\\ * | volume\\ create) ;;
  *)
    case "$1 $2" in container\\ rm | container\\ ls) echo > "$LATE/looked" ;; esac
    exec "$REAL_CLI" "$@"
    ;;
esac
for word; do
  shift
  case $word in run) set -- "$@" create ;; --detach) ;; *) set -- "$@" "$word" ;; esac
done
setsid sh -c '
  echo > "$LATE/asked"
  tries=0
  until [ -e "$LATE/looked" ] || [ $tries -ge 50 ]; do tries=$((tries + 1)); sleep 0.1; done
  sleep 1
  "$REAL_CLI" "$@" > "$LATE/part" 2>&1
  mv "$LATE/part" "$LATE/made"
' late "$@" < /dev/null > /dev/null 2>&1 &
exec sleep 60
`;

test(
  'db: what appears only after the suite that asked for it was interrupted is removed as well',
  limitOfCut,
  async () => {
    const left: string[] = [];
    const cases = [
      ['once', 'SIGTERM'],
      ['once', 'SIGINT'],
      ['once, and then its own clean-up', 'SIGTERM'],
      ['start', 'SIGTERM'],
      ['volume', 'SIGTERM'],
      ['deployed', 'SIGTERM'],
      ['deployed', 'its output is cut'],
      ['server', 'SIGTERM'],
    ] as const;
    for (const [what, how] of cases) {
      const folder = one.makeFolder();
      const program = join(folder, 'late');
      writeFileSync(program, late, { mode: 0o755 });
      const prefix = `rcm-app-cut-${randomBytes(4).toString('hex')}`;
      const suite = spawn(
        process.execPath,
        [join(import.meta.dirname, 'test-support/cut.ts'), what],
        {
          env: {
            ...process.env,
            TEST_PREFIX: prefix,
            LATE: folder,
            REAL_CLI: process.env.CONTAINER_CLI ?? 'docker',
            CONTAINER_CLI: program,
          },
          detached: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      suite.stdout.resume();
      const { pid } = suite;
      assert.ok(pid !== undefined);
      const isMade = (): boolean => existsSync(join(folder, 'made'));
      try {
        await until('it is asked for', 30, () => existsSync(join(folder, 'asked')));
        if (how === 'its output is cut') suite.stdout.destroy();
        else process.kill(-pid, how);
        await endOf(suite, 'the suite that is cut off', 240);
        await until('it is made', 30, isMade);
        // The identifier of a container, or the name of a volume: so it was there.
        const made = readFileSync(join(folder, 'made'), 'utf8').trim();
        assert.match(made, /^([0-9a-f]{64}|rcm-app-cut-\S+)$/);
        const isGone = (): boolean => one.attempted(['inspect', made]).status !== 0;
        await until('it is gone', 10, isGone).catch(() => undefined);
        if (!isGone()) {
          left.push(`${what}, ${how}: it is there`);
          one.attempted(
            what === 'volume' ? ['volume', 'rm', made] : ['rm', '--force', '--volumes', made],
          );
        }
        // Nor does a program go on that could still ask for one. The system takes the ended away.
        await until('its programs end', 10, () => !isRunning(pid)).catch(() => undefined);
        if (isRunning(pid)) left.push(`${what}, ${how}: its program runs`);
      } finally {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // All of it has ended.
        }
        removeAll(prefix);
      }
    }
    assert.deepEqual(left, []);
  },
);

test('db: what is in use for a moment longer is removed all the same', limit, () => {
  const suite = containers('rcm-app');
  const volume = suite.makeVolume('used');
  // Not of the suite that ends, and gone by itself after two seconds.
  one.run(['run', '--detach', '--rm', `--volume=${volume}:/data`, image, 'sleep', '2']);
  assert.notEqual(one.attempted(['volume', 'rm', volume]).status, 0);
  suite.removeAll();
  assert.notEqual(one.attempted(['volume', 'inspect', volume]).status, 0);
});

test(
  'db: a container of a suite ends by itself after a time, for a suite that was ended by force',
  limit,
  async () => {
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
  },
);

test(
  'db: a container runs as it is deployed for one piece of work, and is gone after it',
  limit,
  async () => {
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
  },
);

/** What a suite that was ended by force left goes, by the names that this file gave. */
function removeAll(prefix: string): void {
  for (const [kind, format] of [
    ['container', '{{.Names}}'],
    ['volume', '{{.Name}}'],
    ['network', '{{.Name}}'],
    ['image', '{{.Repository}}:{{.Tag}}'],
  ] as const) {
    const which = { container: ['--all'], volume: [], network: [], image: [imagesOf(prefix)] };
    const names = one.run([kind, 'ls', ...which[kind], `--format=${format}`]).split('\n');
    for (const name of names.filter((found) => found.startsWith(prefix))) {
      const words = kind === 'container' ? ['--volumes'] : [];
      one.attempted([kind, 'rm', ...words, ...(kind === 'network' ? [] : ['--force']), name]);
    }
  }
  for (const name of readdirSync(tmpdir()).filter((found) => found.startsWith(prefix))) {
    rmSync(join(tmpdir(), name), { recursive: true, force: true });
  }
}
