import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { containers, until } from './deployed.ts';
import { committedCopy, publish, startRegistry } from './publishing.ts';
import { keptContexts, writeSizedContext } from './test-support/kept-contexts.ts';

const suite = containers('rcm-pub');
after(suite.removeAll);

test('db: the registry of a test takes one token, comes back where it was, and goes [LD-15/121]', async () => {
  const { registry: pinned } = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../deploy/test-registry/pins.json'), 'utf8'),
  ) as { registry: { version: string; image: string } };
  assert.match(pinned.image, /^registry@sha256:[0-9a-f]{64}$/);

  const own = containers('rcm-pub');
  try {
    const registry = await startRegistry(own);
    assert.match(registry.address, /^127\.0\.0\.1:\d+$/);
    const runs = own.run(['inspect', '--format={{.Config.Image}}', registry.container]).trim();
    assert.equal(runs, pinned.image);
    assert.match(
      own.run(['exec', registry.container, 'registry', '--version']),
      new RegExp(` ${pinned.version.replaceAll('.', '\\.')}\n$`),
    );

    const asked = async (token: string): Promise<number> => {
      const pair = Buffer.from(`${registry.user}:${token}`).toString('base64');
      const headers = { authorization: `Basic ${pair}` };
      return (await fetch(`http://${registry.address}/v2/`, { headers })).status;
    };
    assert.equal(await asked(registry.token), 200);
    assert.equal(await asked(`${registry.token}x`), 401);
    assert.equal((await fetch(`http://${registry.address}/v2/`)).status, 401);
    assert.deepEqual(await registry.tagsOf('own/repository/database'), []);

    registry.stop();
    await assert.rejects(asked(registry.token));
    await registry.start();
    assert.equal(await asked(registry.token), 200);
    own.removeAll();
    assert.notEqual(suite.attempted(['inspect', registry.container]).status, 0);
  } finally {
    own.removeAll();
  }
});

test('db: an image that a command under test built goes with the suite, by its tag or its digest', async () => {
  const own = containers('rcm-pub');
  const registry = await startRegistry(own);
  // Its last part is the same in every run: see `buildImage`.
  const folder = join(own.makeFolder(), 'labelled');
  mkdirSync(folder);
  writeFileSync(join(folder, 'Dockerfile'), 'FROM scratch\nLABEL built=here\n');
  const name = `${registry.address}/own/${own.madeName('built')}`;
  suite.run(['build', '--quiet', '--provenance=false', `--tag=${name}:one`, folder]);
  const login = ['--config', own.makeFolder()];
  const user = `--username=${registry.user}`;
  suite.run([...login, 'login', user, '--password-stdin', registry.address], registry.token);
  suite.run([...login, 'push', '--quiet', `${name}:one`]);
  const digests = suite.run(['inspect', '--format={{json .RepoDigests}}', `${name}:one`]);
  // Another suite can have an image of the same content, which is listed here as well.
  const pulled =
    (JSON.parse(digests) as string[]).find((one) => one.startsWith(`${name}@sha256:`)) ?? '';
  assert.notEqual(pulled, '', digests);
  const isThere = (image: string): boolean =>
    suite.attempted(['image', 'inspect', image]).status === 0;
  suite.run(['image', 'rm', '--force', `${name}:one`]);
  assert.ok(!isThere(pulled));
  suite.run([...login, 'pull', '--quiet', pulled]);
  suite.run(['build', '--quiet', '--label=other=one', `--tag=${name}:two`, folder]);
  assert.ok(isThere(pulled) && isThere(`${name}:two`));
  own.removeAll();
  assert.ok(!isThere(pulled), 'the one with a digest alone is left');
  assert.ok(!isThere(`${name}:two`), 'the one with a tag is left');
});

test('db: the copy of the repository is one commit of the tree in work [ADR-001]', () => {
  const copy = committedCopy(suite);
  assert.match(copy.commit, /^[0-9a-f]{40}$/);
  assert.equal(copy.git('rev-parse', 'HEAD'), copy.commit);
  assert.equal(copy.git('status', '--porcelain'), '');
  const own = 'packages/test-db/src/publishing.test.ts';
  assert.equal(
    readFileSync(join(copy.folder, own), 'utf8'),
    readFileSync(import.meta.filename, 'utf8'),
  );
  assert.ok(!existsSync(join(copy.folder, 'node_modules')));
});

test('db: a command under test that builds again leaves no context in the build cache each time', async () => {
  const bytes = 5_000_000;
  // It builds as the publishing command does: with settings of Docker in a folder of its own,
  // and from a folder that is another each time under a name that is not.
  const folder = suite.makeFolder();
  mkdirSync(join(folder, 'tools/deploy'), { recursive: true });
  writeFileSync(
    join(folder, 'tools/deploy/publish.ts'),
    `import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const folder = mkdtempSync(join(tmpdir(), 'sized-'));
cpSync(process.env.TEST_CONTEXT ?? '', join(folder, 'sized'), { recursive: true });
const tag = \`--tag=\${process.env.TEST_NAME ?? ''}\`;
execFileSync('docker', ['build', '--quiet', '--provenance=false', tag, join(folder, 'sized')], {
  env: { ...process.env, DOCKER_CONFIG: join(folder, 'docker') },
});
`,
  );
  const context = suite.makeFolder();
  writeSizedContext(context, bytes);
  const before = keptContexts(suite, bytes);
  const builds = 5;
  for (let count = 0; count < builds; count += 1) {
    const copy = { folder, commit: '', git: () => '' };
    const ended = await publish(suite, copy, {
      TEST_CONTEXT: context,
      TEST_NAME: suite.madeName('sized'),
    });
    assert.deepEqual([ended.status, ended.stderr], [0, '']);
  }
  const after = keptContexts(suite, bytes);
  assert.notEqual(after.length, 0, 'the contexts were not found');
  // As in `deployed.test.ts`: the first ever, and one more beside another run of this test.
  const added = after.filter((id) => !before.includes(id));
  assert.ok(added.length <= 2, `${String(builds)} builds left ${String(added.length)}`);
});

test('db: a suite that is interrupted while it publishes leaves no image, registry, folder or program', async () => {
  const left: Record<string, string[]> = {};
  for (const how of ['SIGTERM to all', 'its output is cut'] as const) {
    const prefix = `rcm-pub-cut-${randomBytes(4).toString('hex')}`;
    // Its push does not end, so that it is in the middle of one when it is interrupted.
    const folder = suite.makeFolder();
    const path = process.env.PATH ?? '';
    writeFileSync(
      join(folder, 'docker'),
      `#!/bin/sh\nif [ "$1" = push ]; then echo > '${folder}/pushes'; exec sleep 60; fi\nPATH='${path}' exec docker "$@"\n`,
      { mode: 0o755 },
    );
    const program = spawn(
      process.execPath,
      [join(import.meta.dirname, 'test-support/publishes.ts')],
      {
        env: { ...process.env, TEST_PREFIX: prefix, PATH: folder + delimiter + path },
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    program.stdout.resume();
    const ended = once(program, 'exit');
    // At its registry, as it names them. All of them take long to list.
    const images = [`--filter=reference=*/own/${prefix}*/*`, '--format={{.Repository}}:{{.Tag}}'];
    const found = (): string[] =>
      [
        ...suite.run(['ps', '--all', '--format={{.Names}}']).split('\n'),
        ...suite.run(['image', 'ls', ...images]).split('\n'),
        ...readdirSync(tmpdir()),
      ].filter((name) => name.includes(prefix));
    /** The programs that stand in a folder of the suite, or in one that was. */
    const running = (): string[] =>
      readdirSync('/proc').filter((id) => {
        try {
          return /^\d+$/.test(id) && readlinkSync(`/proc/${id}/cwd`).includes(prefix);
        } catch {
          return false; // It has ended.
        }
      });
    try {
      await until('it pushes an image', 120, () => existsSync(join(folder, 'pushes')));
      assert.ok(found().some((name) => name.includes('/database:')));
      const { pid } = program;
      assert.ok(pid !== undefined);
      if (how === 'SIGTERM to all') process.kill(-pid, 'SIGTERM');
      else program.stdout.destroy();
      await ended;
      // The system takes away what has ended.
      await until('its programs end', 5, () => running().length === 0).catch(() => undefined);
      left[how] = [...found(), ...running().map((id) => `the program ${id}`)];
    } finally {
      program.kill('SIGKILL');
      for (const id of running()) process.kill(Number(id), 'SIGKILL');
      for (const name of found()) {
        suite.attempted(['rm', '--force', '--volumes', name]);
        suite.attempted(['image', 'rm', '--force', name]);
        rmSync(join(tmpdir(), basename(name)), { recursive: true, force: true });
      }
    }
  }
  assert.deepEqual(left, { 'SIGTERM to all': [], 'its output is cut': [] });
});
