import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { layers, supportIsForTests } from '../lint/layers.ts';
import { throwawayRepo } from '../check/test-support/throwaway-repo.ts';
import { filesOf, neededPackages, settle } from './application.ts';
import { fetchPinned, writeContext, type PinnedPackage } from './context.ts';

const genuine = Buffer.from('the package as it was pinned');
const folder = mkdtempSync(join(tmpdir(), 'rcm-context-'));
const http = createServer((request, response) => {
  if (request.url === '/silent') return;
  if (request.url === '/gone') response.writeHead(404).end();
  else if (request.url?.startsWith('/moved')) {
    response.writeHead(302, { location: request.url.slice('/moved'.length) }).end();
  } else response.end(request.url === '/genuine' ? genuine : 'another file under the same name');
});
let base: string;
before(async () => {
  await new Promise<void>((resolved) => http.listen(0, '127.0.0.1', resolved));
  base = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
});
after(() => {
  http.closeAllConnections();
  http.close();
  rmSync(folder, { recursive: true, force: true });
});

const pinned = (...paths: string[]): PinnedPackage => ({
  file: 'sample.deb',
  addresses: paths.map((path) => base + path),
  checksum: { algorithm: 'sha256', value: createHash('sha256').update(genuine).digest('hex') },
});

test('context: a package is taken only as it was pinned, from the first address that has it [ADR-001]', async () => {
  assert.deepEqual(
    await fetchPinned(pinned('/silent', '/gone', '/changed', '/genuine'), 300),
    genuine,
  );
  await assert.rejects(
    fetchPinned(pinned('/gone', '/changed')),
    /sample\.deb could not be fetched: .*answered 404; .*served another file than the pinned/,
  );
  // An address that sends elsewhere is followed, and what is there is held against the pin.
  assert.deepEqual(await fetchPinned(pinned('/moved/genuine')), genuine);
  await assert.rejects(fetchPinned(pinned('/moved/changed')), /another file than the pinned/);
});

test('context: it holds the folder of the image and the packages, and nothing old [ADR-001]', async () => {
  const made = join(folder, 'made');
  await writeContext('database', made, [pinned('/genuine')]);
  const tracked = readdirSync(resolve(import.meta.dirname, '../../deploy/database'));
  assert.deepEqual(readdirSync(made).sort(), [...tracked, 'packages'].sort());
  assert.deepEqual(readdirSync(join(made, 'packages')), ['sample.deb']);
  assert.deepEqual(readFileSync(join(made, 'packages/sample.deb')), genuine);

  await assert.rejects(writeContext('database', made, [pinned('/genuine')]), /is not empty/);
  // The name of a pin is the name of a file in that folder, and nothing else.
  for (const file of ['../rcm-health', '/tmp/x.deb', 'a/b.deb', '..', '.hidden', '', 'a\nb']) {
    const place = join(folder, 'named');
    await assert.rejects(
      writeContext('database', place, [{ ...pinned('/genuine'), file }]),
      /is not a plain file name/,
      file,
    );
    assert.ok(!existsSync(place));
  }
  // A package that cannot be had leaves nothing that could be built.
  const refused = join(folder, 'refused');
  await assert.rejects(writeContext('database', refused, [pinned('/changed')]), /pinned/);
  assert.deepEqual(readdirSync(refused), []);
});

test('context: the command says how it is used and ends with a code [ADR-001]', () => {
  const run = (...args: string[]): { status: number | null; stderr: string } =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'main.ts'), ...args], {
      encoding: 'utf8',
      // What it writes by mistake does not get into the repository.
      cwd: folder,
    });
  const place = join(folder, 'command');
  for (const args of [
    [],
    ['nothing', place],
    ['database', place, 'more'],
    ['database', '--other'],
  ]) {
    const { status, stderr } = run(...args);
    assert.equal(status, 2);
    assert.match(
      stderr,
      /^deploy:context: name one image \(database, application\), then its folder \[--uncommitted\]\n$/,
    );
  }
  assert.ok(!existsSync(place));
  const full = join(folder, 'full');
  writeFileSync(full, '');
  assert.equal(run('database', full).status, 1, 'a file where the folder should be');
});

const manifest = (name: string, kind: string, ...dependencies: string[]): string =>
  JSON.stringify({
    name: `@rcm/${name}`,
    rcm: { kind },
    dependencies: Object.fromEntries(dependencies.map((one) => [one, 'workspace:*'])),
    devDependencies: { '@rcm/helper': 'workspace:*' },
  });

test('context: the application takes what its manifests ask for, and no test of it [ADR-001]', async (t) => {
  const repo = throwawayRepo(t, {
    'deploy/application/pins.json': '{}',
    'pnpm-lock.yaml': '',
    'pnpm-workspace.yaml': '',
    'apps/api/package.json': manifest('api', 'server', '@rcm/one', 'fastify'),
    'apps/api/src/main.ts': '',
    'apps/api/src/main.test.ts': '',
    'apps/api/src/page.test.tsx': '',
    'apps/api/src/latest.ts': '',
    'apps/api/src/test-support/run.ts': '',
    'apps/api/src/fixtures/sample.json': '',
    'apps/keys/package.json': manifest('keys', 'server', '@rcm/key-store'),
    'apps/keys/src/main.ts': '',
    'apps/keys/src/init.ts': '',
    'apps/keys/src/door.test.ts': '',
    'apps/keys/src/test-support/program.ts': '',
    'apps/taker/package.json': manifest('taker', 'server', '@rcm/one'),
    'apps/taker/src/main.ts': '',
    'apps/taker/src/health.ts': '',
    'apps/taker/src/taker.test.ts': '',
    'apps/taker/src/test-support/program.ts': '',
    'apps/runner/package.json': manifest('runner', 'server', '@rcm/two'),
    'apps/runner/src/main.ts': '',
    'apps/runner/src/health.ts': '',
    'apps/runner/src/runner.test.ts': '',
    'apps/runner/src/test-support/program.ts': '',
    'apps/web/package.json': manifest('web', 'web', '@rcm/four'),
    'packages/one/package.json': manifest('one', 'context', '@rcm/two'),
    'packages/one/src/index.ts': '',
    'packages/one/src/deep/part.ts': '',
    'packages/one/vectors.json': '',
    'packages/one/README.txt': '',
    'packages/two/package.json': manifest('two', 'core', '@rcm/one'),
    'packages/two/src/index.ts': '',
    'packages/four/package.json': manifest('four', 'ui'),
    'packages/helper/package.json': manifest('helper', 'support'),
    'packages/schema/package.json': manifest('schema', 'data'),
    'packages/schema/bootstrap.sql': '',
    'packages/schema/function-bodies.json': '',
    'packages/schema/schema.sql': '',
    'packages/schema/migrations/1_first.sql': '',
    'packages/schema/migrations/exceptions.json': '',
    'packages/schema/src/command.ts': '',
    'packages/schema/src/new-migration.ts': '',
    'packages/schema/src/write-bootstrap.ts': '',
    'packages/key-store/package.json': manifest('key-store', 'context', '@rcm/schema'),
    'packages/key-store/bootstrap.sql': '',
    'packages/key-store/function-bodies.json': '',
    'packages/key-store/notes.sql': '',
    'packages/key-store/migrations/1_first.sql': '',
    'packages/key-store/src/command.ts': '',
    'packages/key-store/src/command.test.ts': '',
    'packages/key-store/src/test-support/keys.ts': '',
    'packages/key-store/src/deployed-databases.ts': '',
    'packages/key-store/src/write-bootstrap.ts': '',
    'packages/key-store/src/write-deployment.ts': '',
    'packages/one/src/write-bootstrap.ts': '',
    // A program too, which no manifest of the server asks for.
    'packages/shipped-tables/package.json': manifest('shipped-tables', 'context', '@rcm/schema'),
    'packages/shipped-tables/src/command.ts': '',
    'packages/shipped-tables/src/command.test.ts': '',
    'packages/shipped-tables/src/test-support/bundles.ts': '',
  });
  // What was never committed is not of the product, whatever its name.
  repo.write('apps/api/src/notes.ts', '');
  repo.write('packages/one/src/.env', '');

  assert.deepEqual(neededPackages(repo.dir), [
    'apps/api',
    'apps/keys',
    'apps/runner',
    'apps/taker',
    'packages/key-store',
    'packages/one',
    'packages/schema',
    'packages/shipped-tables',
    'packages/two',
  ]);
  assert.deepEqual(filesOf(repo.dir), [
    'apps/api/package.json',
    'apps/api/src/latest.ts',
    'apps/api/src/main.ts',
    'apps/keys/package.json',
    'apps/keys/src/init.ts',
    'apps/keys/src/main.ts',
    'apps/runner/package.json',
    'apps/runner/src/health.ts',
    'apps/runner/src/main.ts',
    'apps/taker/package.json',
    'apps/taker/src/health.ts',
    'apps/taker/src/main.ts',
    'package.json',
    'packages/key-store/bootstrap.sql',
    'packages/key-store/function-bodies.json',
    'packages/key-store/migrations/1_first.sql',
    'packages/key-store/package.json',
    'packages/key-store/src/command.ts',
    'packages/one/package.json',
    'packages/one/src/deep/part.ts',
    'packages/one/src/index.ts',
    'packages/one/src/write-bootstrap.ts',
    'packages/schema/bootstrap.sql',
    'packages/schema/function-bodies.json',
    'packages/schema/migrations/1_first.sql',
    'packages/schema/migrations/exceptions.json',
    'packages/schema/package.json',
    'packages/schema/src/command.ts',
    'packages/shipped-tables/package.json',
    'packages/shipped-tables/src/command.ts',
    'packages/two/package.json',
    'packages/two/src/index.ts',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
  ]);

  // The command refuses what may not be in it, however far it lies, and writes nothing.
  const inWork = ['tools/deploy/main.ts', 'application', '--uncommitted'] as const;
  const made = join(folder, 'refused application');
  for (const [name, kind, reason] of [
    ['helper', 'support', supportIsForTests],
    ['four', 'ui', layers.server.message],
    ['web', 'web', layers.server.message],
  ] as const) {
    repo.write('packages/two/package.json', manifest('two', 'core', `@rcm/${name}`));
    const { code, output } = await repo.node(...inWork, made);
    assert.equal(code, 1, kind);
    assert.equal(
      output,
      `deploy:context: packages/two depends on @rcm/${name}, which is not for the image: ${reason}\n`,
    );
    assert.deepEqual(readdirSync(made), []);
  }
  // Nor does a folder stay that the packages could not be installed in.
  repo.write('packages/two/package.json', manifest('two', 'core'));
  const { code, output } = await repo.node(...inWork, made);
  assert.equal(code, 1);
  assert.match(output, /^deploy:context: the packages were not installed: [^]*lockfile/);
  assert.deepEqual(readdirSync(made), []);

  for (const [name, text] of [
    ['helper', JSON.stringify({ name: '@rcm/helper' })],
    ['gone', '{}'],
  ] as const) {
    repo.write(`packages/${name}/package.json`, text);
    repo.write('packages/two/package.json', manifest('two', 'core', `@rcm/${name}`));
    assert.throws(() => neededPackages(repo.dir), /which is not for the image/, name);
  }
});

test('context: every source file in the image is one that a program of it imports [NFR-SEC-03]', () => {
  const root = resolve(import.meta.dirname, '../..');
  const sources = filesOf(root).filter((path) => /\/src\/.*\.tsx?$/.test(path));
  // The programs, and the entry of each package, which is what another imports it by.
  const reached = new Set([
    'apps/api/src/main.ts',
    'apps/api/src/release.ts',
    'apps/keys/src/main.ts',
    'apps/keys/src/init.ts',
    'apps/keys/src/root.ts',
    'apps/taker/src/main.ts',
    'apps/taker/src/health.ts',
    'apps/runner/src/main.ts',
    'apps/runner/src/health.ts',
    'packages/schema/src/command.ts',
    'packages/shipped-tables/src/command.ts',
    'packages/key-store/src/command.ts',
    ...sources.filter((path) => /^packages\/[^/]+\/src\/index\.ts$/.test(path)),
  ]);
  // A set gives what is added to it while it is walked.
  for (const path of reached) {
    const text = readFileSync(join(root, path), 'utf8');
    for (const [, name = ''] of text.matchAll(/(?:\bfrom|\bimport\(?) ?'(\.[^']+)'/g)) {
      reached.add(join(dirname(path), name));
    }
  }
  assert.ok(reached.has('packages/schema/src/command-run.ts'));
  assert.ok(reached.has('packages/schema/src/release-rows.ts'));
  assert.deepEqual([...reached].sort(), sources);
});

test('context: the application is that of the commit, or its context is refused [ADR-001]', async (t) => {
  const repo = throwawayRepo(t, {
    'deploy/application/pins.json': '{}',
    'pnpm-lock.yaml': '',
    'pnpm-workspace.yaml': '',
    'apps/api/package.json': manifest('api', 'server', '@rcm/one'),
    'apps/api/src/main.ts': 'committed',
    'apps/keys/package.json': manifest('keys', 'server'),
    'apps/taker/package.json': manifest('taker', 'server'),
    'apps/runner/package.json': manifest('runner', 'server'),
    'apps/web/src/page.ts': '',
    'packages/one/package.json': manifest('one', 'core'),
    'packages/one/src/index.ts': '',
    'packages/schema/package.json': manifest('schema', 'data'),
    'packages/schema/bootstrap.sql': '',
    'packages/schema/migrations/1_first.sql': '',
    'packages/shipped-tables/package.json': manifest('shipped-tables', 'context'),
    'packages/key-store/package.json': manifest('key-store', 'context'),
  });
  const made = join(folder, 'of the commit');
  const said = async (...more: string[]): Promise<string> => {
    const { code, output } = await repo.node('tools/deploy/main.ts', 'application', made, ...more);
    assert.equal(code, 1);
    assert.deepEqual(readdirSync(made), []);
    return output;
  };
  // The lock file of this repository installs nothing: that is how far a clean tree comes.
  const goesOn = /^deploy:context: the packages were not installed: /;
  assert.match(await said(), goesOn);

  for (const [path, change] of [
    [
      'apps/api/src/main.ts',
      () => {
        repo.write('apps/api/src/main.ts', 'edited');
      },
    ],
    [
      'apps/api/src/a name "new".ts',
      () => {
        repo.write('apps/api/src/a name "new".ts', '');
      },
    ],
    [
      'packages/one/package.json',
      () => {
        repo.write('packages/one/package.json', manifest('one', 'data'));
      },
    ],
    [
      'packages/schema/migrations/1_first.sql',
      () => repo.mustGit('rm', '--quiet', 'packages/schema/migrations/1_first.sql'),
    ],
    [
      'packages/schema/bootstrap.sql',
      () => {
        repo.write('packages/schema/bootstrap.sql', 'edited');
        repo.mustGit('add', 'packages/schema/bootstrap.sql');
      },
    ],
    [
      'package.json',
      () => {
        repo.write('package.json', '{ "type": "module" }');
      },
    ],
    [
      'deploy/application/Dockerfile',
      () => {
        repo.write('deploy/application/Dockerfile', 'FROM x');
      },
    ],
  ] as const) {
    change();
    assert.equal(
      await said(),
      `deploy:context: ${path} is not as it was committed: commit it, or take it back\n`,
    );
    assert.match(await said('--uncommitted'), goesOn, path);
    repo.mustGit('reset', '--quiet', '--hard');
    repo.mustGit('clean', '--quiet', '--force', '-d');
  }
  // What the image does not hold may be in work.
  repo.write('apps/web/src/page.ts', 'edited');
  repo.write('packages/schema/notes.txt', '');
  assert.match(await said(), goesOn);
});

test('context: what is installed runs elsewhere, and holds no test of others [ADR-001]', () => {
  const top = join(folder, 'installed');
  const modules = join(top, 'node_modules/.pnpm/one/node_modules/one');
  for (const path of [
    'test',
    'lib/tests',
    '__tests__',
    'lib/benchmark',
    'benchmarks',
    'example',
    'lib/examples',
    'fixtures',
    '.github',
    'node_modules/.bin',
  ]) {
    mkdirSync(join(modules, path), { recursive: true });
    writeFileSync(join(modules, path, 'x'), '');
  }
  const kept = [
    'lib/latest.js',
    'index.js',
    'contest.js',
    'lib/map.js',
    'lib/testing.js',
    'lib/my-example.js',
  ];
  const others = [
    'lib/a.test.js',
    'lib/a.test.d.ts',
    'lib/a.test-d.ts',
    'test.js',
    'lib/test.mjs',
    'lib/test.d.ts',
    'index.js.map',
    'index.d.ts.map',
  ];
  const rest = [...kept, ...others];
  for (const path of rest) writeFileSync(join(modules, path), '', { mode: 0o600 });
  writeFileSync(join(top, 'node_modules/.modules.yaml'), '');
  writeFileSync(join(top, 'node_modules/.pnpm-workspace-state-v1.json'), '');
  writeFileSync(join(top, 'node_modules/.pnpm/lock.yaml'), '');
  symlinkSync('.pnpm/one/node_modules/one', join(top, 'node_modules/one'));

  settle(top, top);
  const files = (path: string): string[] =>
    readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(join(path, entry.name)) : [entry.name],
    );
  assert.deepEqual(files(top).sort(), ['one', ...kept.map((path) => basename(path))].sort());
  assert.equal(statSync(join(modules, 'index.js')).mode & 0o777, 0o644);
  assert.equal(statSync(join(modules, 'lib')).mode & 0o777, 0o755);

  // A link that leads out would lead nowhere, or to something else, in the image.
  for (const target of [modules, '../..', '../../installed-too', 'nowhere']) {
    const link = join(top, 'node_modules/two');
    symlinkSync(target, link);
    assert.throws(() => {
      settle(top, top);
    }, /^Error: node_modules\/two is a link that leads out of the folder$/);
    rmSync(link);
  }
});
