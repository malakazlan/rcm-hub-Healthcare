import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import {
  committedCopy,
  containers,
  databaseOptions,
  inside,
  pins,
  poolerOptions,
  publish,
  stackSuite,
  startRegistry,
  until,
  type Ended,
} from '@rcm/test-db';
import { mentionsPort } from './test-support/mentions-port.ts';

const suite = containers('rcm-app');
const {
  asDeployed,
  attempted,
  buildContext,
  buildImage,
  exitOf,
  isHealthy,
  logOf,
  makeFolder,
  makeNetwork,
  makeVolume,
  once,
  madeName,
  portOf,
  removeAll,
  run,
  start,
} = suite;
const root = resolve(import.meta.dirname, '../../..');
const readText = (path: string): string => readFileSync(join(root, path), 'utf8');

const build = 'a1b2c3d4e5f6';
const databaseName = 'rcm-database';
const poolerName = 'rcm-pooler';
/** The image's own user, which holds two, and numbers that hold those of the other roles. */
const numbers = {
  rcm_application: 1000,
  rcm_resolve: 1000,
  rcm_emergency: 2002,
  rcm_queue: 2006,
  rcm_job_interactive: 2007,
  rcm_job_normal: 2008,
  rcm_job_bulk: 2009,
  rcm_key_service: 2005,
};
const health = ['node', '/usr/local/lib/rcm-health.mjs'];

let context: string;
/** Built without a word about its commit, and with one. */
let unnamed: string;
let image: string;
let databaseImage: string;
let network: string;
let volumes: { data: string; socket: string; certificates: string };
let database: string;
let pooler: string;

const sql = (text: string): string =>
  run(
    ['exec', '--interactive', database, 'psql', `--host=${inside.socket}`, '--dbname=rcm'].concat([
      '--no-psqlrc',
      '--quiet',
      '--tuples-only',
      '--no-align',
      '--set=ON_ERROR_STOP=1',
    ]),
    text,
  ).trim();

/** As the product runs its containers: no right to spare, and no place to write but `/tmp`. */
const confined = [
  '--read-only',
  '--tmpfs=/tmp:size=16m',
  '--memory=256m',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  // Without it a container has a place in memory where anybody writes: `/dev/shm`.
  '--ipc=none',
];
const published = '--publish=127.0.0.1::4100';
/** The address of the pooler with the files of one role, which stand in the container. */
const addressOf = (role: string, folder: string): string =>
  `postgres://${role}@${poolerName}:6432/rcm?sslmode=verify-full` +
  Object.entries({ sslrootcert: 'authority.crt', sslcert: 'client.crt', sslkey: 'client.key' })
    .map(([name, file]) => `&${name}=${folder}/${file}`)
    .join('');
const mountOf = (role: string, folder: string): string =>
  `--mount=type=volume,src=${volumes.certificates},dst=${folder},volume-subpath=${role},readonly`;
const connectedAs = (role: keyof typeof numbers): string[] => [
  ...confined,
  `--network=${network}`,
  mountOf(role, inside.certificates),
  `--env=RCM_DATABASE_URL=${addressOf('rcm_application', inside.certificates)}`,
];
/** The second way of the server to the database, which it needs when sessions are on. */
const resolving = (): string[] => [
  mountOf('rcm_resolve', '/run/rcm/resolver'),
  `--env=RCM_RESOLVE_DATABASE_URL=${addressOf('rcm_resolve', '/run/rcm/resolver')}`,
];

const ask = async (
  server: string,
  path: string,
): Promise<{ status: number; body: unknown } | null> => {
  try {
    const response = await fetch(`http://127.0.0.1:${String(portOf(server, 4100))}${path}`);
    return { status: response.status, body: await response.json() };
  } catch {
    return null;
  }
};
const isReady = async (server: string): Promise<number | null> =>
  (await ask(server, '/readyz'))?.status ?? null;
const answers = (server: string): Promise<void> =>
  until('the server answers', 30, async () => (await ask(server, '/healthz')) !== null);

/** A word of the database command, from the image of the application, over the socket. */
const command = (user: number, word: string, variable: string, role: string): Ended =>
  once(
    [
      ...confined,
      `--user=${String(user)}:${String(pins.groups.rcm_socket)}`,
      '--network=none',
      `--volume=${volumes.socket}:${inside.socket}`,
      `--env=${variable}=postgres://${role}@localhost/rcm?host=${inside.socket}`,
    ],
    image,
    ['node', 'packages/schema/src/command.ts', word],
  );
const { postgres, rcm_release: release } = pins.users;
const superuser = ['RCM_DATABASE_SUPERUSER_URL', 'postgres'] as const;
const migration = ['RCM_DATABASE_MIGRATION_URL', 'rcm_migration'] as const;

/** Two invented firms, of which the session is of the first. */
const [firm, other] = ['a', 'b'].map((end) => `0193a000-0000-7000-8000-00000000000${end}`);
const token = createHash('sha256').update('an invented session of a server').digest('base64url');
const fixture = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
  VALUES ('${String(firm)}', 'active', false, 'America/New_York'), ('${String(other)}', 'active', false, 'America/New_York');
INSERT INTO identity.account (id, firm_id, kind, state)
  VALUES ('0193a000-0000-7000-8000-0000000000c1', '${String(firm)}', 'firm_user', 'active');
INSERT INTO identity.session
  (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
  VALUES ('${String(firm)}', '0193a000-0000-7000-8000-0000000000c1',
    decode('${createHash('sha256').update(token).digest('hex')}', 'hex'),
    clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active');`;

before(async () => {
  databaseImage = buildImage('database', buildContext('database'));
  context = buildContext('application');
  unnamed = buildImage('application', context);
  image = buildImage('application', context, `--build-arg=BUILD=${build}`);
  network = makeNetwork();
  volumes = {
    data: makeVolume('data'),
    socket: makeVolume('socket'),
    certificates: makeVolume('certificates'),
  };
  const certificates = once(
    ['--user=root', '--network=none', `--volume=${volumes.certificates}:/certificates`],
    databaseImage,
    ['rcm-certificates', '/certificates', '--pooler-names', poolerName].concat(
      Object.entries(numbers).flatMap(([role, number]) => ['--owner', `${role}=${String(number)}`]),
      ['--together', 'rcm_application,rcm_resolve'],
    ),
  );
  assert.equal(certificates.status, 0, certificates.stderr);
  database = start(
    'database',
    [...databaseOptions(network, volumes.data, volumes.socket), `--network-alias=${databaseName}`],
    databaseImage,
    'rcm-database',
  );
  pooler = start(
    'pooler',
    [
      ...poolerOptions(network, volumes.certificates, volumes.socket),
      `--network-alias=${poolerName}`,
    ],
    databaseImage,
    'rcm-pooler',
  );
  await until('the database is healthy', 60, () => isHealthy(database));
  // An empty database: this is a first deployment.
  assert.deepEqual(command(postgres, 'roles', ...superuser), {
    status: 0,
    stdout: 'roles: applied\n',
    stderr: '',
  });
  const migrated = command(release, 'migrate', ...migration);
  assert.deepEqual([migrated.status, migrated.stderr], [0, '']);
  sql(fixture);
  await until('the pooler is healthy', 60, () => isHealthy(pooler));
});
after(removeAll);

/** The stack of the file, with these images. Only its database is brought up. */
const stacks = stackSuite('rcm-tbl');
after(stacks.removeAll);

test('image: it starts and loads every package [ADR-001]', async () => {
  const server = start('alone', [...confined, published], unnamed);
  await answers(server);
  assert.deepEqual(await ask(server, '/healthz'), {
    status: 200,
    body: { status: 'ok', build: 'dev' },
  });
  // It has no database, and says so: it is alive and not ready.
  assert.equal(await isReady(server), 503);
  await until('the container is healthy', 30, () => isHealthy(server));
  await stopped(server);
  const named = start('named', [...confined, published], image);
  await answers(named);
  assert.deepEqual((await ask(named, '/healthz'))?.body, { status: 'ok', build });

  // Every package by its name's entry file, from where it stands.
  const loads = `
    const { readdirSync, readFileSync } = await import('node:fs');
    const names = [];
    for (const name of readdirSync('packages')) {
      const { exports } = JSON.parse(readFileSync('packages/' + name + '/package.json', 'utf8'));
      const loaded = await import('/app/packages/' + name + '/' + exports);
      if (Object.keys(loaded).length > 0) names.push(name);
    }
    console.log(names.join(' '));`;
  const loaded = once(confined, image, ['node', '--input-type=module', '--eval', loads]);
  assert.deepEqual([loaded.status, loaded.stderr], [0, '']);
  const packages = [...needed().folders].filter((folder) => folder.startsWith('packages/'));
  assert.ok(packages.includes('packages/data'));
  assert.deepEqual(
    loaded.stdout.trim().split(' '),
    packages.map((folder) => folder.replace('packages/', '')),
  );

  // And the operations of the server, whose files need what only the server depends on.
  const listed = once(confined, image, [
    'node',
    '--input-type=module',
    '--eval',
    `const { operations } = await import('/app/apps/api/src/operations.ts');
     console.log(operations.map(({ name }) => name).join(' '));`,
  ]);
  assert.deepEqual([listed.status, listed.stderr], [0, '']);
  const names = listed.stdout.trim().split(' ');
  for (const name of ['session.list_own', 'session.sign_out', 'user.sessions.end', 'file.check']) {
    assert.ok(names.includes(name), name);
  }

  // Its health is a 200 of the server, and nothing else is.
  assert.notEqual(once(confined, image, health).status, 0, 'nobody listens');
  const strange = start(
    'strange',
    [...confined, '--no-healthcheck'],
    image,
    'node',
    '--eval',
    `let asked = 0;
     require('node:http').createServer((request, response) => {
       asked += 1;
       if (asked === 1) response.end('up');
       if (asked === 2) response.writeHead(503).end();
       if (asked === 3) response.writeHead(204).end();
     }).listen(4100, () => console.log('listening'));`,
  );
  await until('it listens', 10, () => logOf(strange).includes('listening'));
  for (const [what, status] of [
    ['200', 0],
    ['503', 1],
    ['204', 1],
    ['silence', 1],
  ] as const) {
    assert.equal(attempted(['exec', strange, ...health]).status, status, what);
  }
});

test('image: the base and Node are the pinned ones, and nothing is fetched while building [ADR-001]', () => {
  // It was built without a network, by `buildImage`.
  const { node } = JSON.parse(readText('deploy/application/pins.json')) as {
    node: { version: string };
  };
  assert.equal(once([], image, ['node', '--version']).stdout, `v${node.version}\n`);

  const configured = (of: string): Record<string, unknown> =>
    JSON.parse(run(['inspect', '--format={{json .Config}}', of])) as Record<string, unknown>;
  const { User, Cmd, Entrypoint, StopSignal, WorkingDir, Labels, Env, ExposedPorts } =
    configured(image);
  assert.deepEqual([User, WorkingDir, StopSignal], ['node', '/app', 'SIGTERM']);
  assert.deepEqual(Cmd, ['node', 'apps/api/src/main.ts']);
  assert.deepEqual(Entrypoint ?? [], []);
  assert.equal(ExposedPorts, undefined);
  assert.deepEqual(Labels, { 'org.opencontainers.image.revision': build });
  // Nothing of the machine that built it, and no secret: every variable is here.
  assert.deepEqual(
    (Env as string[]).filter((one) => !/^(PATH|NODE_VERSION|YARN_VERSION)=/.test(one)).sort(),
    [`BUILD=${build}`, 'LISTEN_HOST=0.0.0.0', 'NODE_ENV=production', 'PORT=4100'],
  );
  assert.deepEqual(configured(unnamed).Labels, { 'org.opencontainers.image.revision': 'dev' });

  // Written twice from the same commit, the folder is the same.
  const sizes = (folder: string, inFolder = ''): string[] =>
    readdirSync(join(folder, inFolder), { withFileTypes: true }).flatMap((entry) => {
      const path = join(inFolder, entry.name);
      if (entry.isDirectory()) return [path, ...sizes(folder, path)];
      if (entry.isSymbolicLink()) return `${path} -> ${readlinkSync(join(folder, path))}`;
      const { size, nlink } = statSync(join(folder, path));
      // A file of its own, and not another name of one that stands elsewhere.
      assert.equal(nlink, 1, path);
      return `${path} ${String(size)}`;
    });
  const first = sizes(context);
  assert.ok(first.length > 1000);
  assert.deepEqual(sizes(buildContext('application')), first);
});

test('image: it runs as nobody special and writes nowhere [NFR-SEC]', () => {
  const server = start('confined', confined, image);
  assert.match(run(['exec', server, 'cat', '/proc/1/status']), /^Uid:\t1000\t1000\t1000\t1000$/m);
  assert.equal(run(['exec', server, 'id']), 'uid=1000(node) gid=1000(node) groups=1000(node)\n');
  assert.notEqual(attempted(['exec', server, 'touch', '/app/x']).status, 0);
  assert.equal(attempted(['exec', server, 'touch', '/tmp/x']).status, 0);

  const folders = "find / -type d -writable -not -path '/proc/*' 2>/dev/null || :";
  // The other takes message queues of the kernel, and no file.
  assert.equal(run(['exec', server, 'sh', '-c', folders]), '/dev/mqueue\n/tmp\n');

  // Nor is there more to write where the file system is not read-only.
  const place = "find / -xdev -not -type l -writable -not -path '/proc/*'";
  const { stdout } = once([], image, ['sh', '-c', place]);
  assert.deepEqual(stdout.trim().split('\n').sort(), ['/run/lock', '/tmp', '/var/tmp']);
  for (const path of ['/app/x', '/app/apps/api/src/main.ts', '/app/node_modules/x']) {
    const { stderr } = once([], image, ['sh', '-c', `echo x >> ${path}`]);
    assert.match(stderr, /Permission denied/, path);
  }
  // No program lends the rights of its owner or its group to who runs it.
  const lends = once(['--user=root'], image, [
    'find',
    '/',
    '-xdev',
    '-not',
    '-type',
    'd',
    '-perm',
    '/6000',
  ]);
  assert.deepEqual(lends, { status: 0, stdout: '', stderr: '' });
  const notRoots = once([], image, ['find', '/app', '-not', '-user', 'root']);
  assert.deepEqual(notRoots, { status: 0, stdout: '', stderr: '' });
});

test('image: the folders of the runners are theirs and of the group of the taker, and nothing else is of another owner [ADR-014, LD-205]', () => {
  const listed = once(['--user=root', '--network=none'], image, [
    ...['find', '/', '-xdev', '(', '-not', '-user', 'root', '-o', '-not', '-group', 'root'],
    ...['-o', '-perm', '/6000', '-o', '-path', '/run/rcm*', ')'],
    ...['-printf', '%m %U:%G %y %p\\n'],
  ]);
  assert.deepEqual([listed.status, listed.stderr], [0, '']);
  assert.deepEqual(listed.stdout.trim().split('\n').sort(), [
    // The set-group bit gives the socket file the group of the taker.
    '2750 1107:1106 d /run/rcm/work-fast',
    '2750 1107:1106 d /run/rcm/work/fast',
    '2750 1108:1106 d /run/rcm/work-normal',
    '2750 1108:1106 d /run/rcm/work/normal',
    '2750 1109:1106 d /run/rcm/work-bulk',
    '2750 1109:1106 d /run/rcm/work/bulk',
    // As the base has them.
    '640 0:4 f /var/log/apt/term.log',
    '640 0:42 f /etc/gshadow',
    '640 0:42 f /etc/gshadow-',
    '640 0:42 f /etc/shadow',
    '640 0:42 f /etc/shadow-',
    '660 0:43 f /var/log/btmp',
    '664 0:43 f /var/log/lastlog',
    '664 0:43 f /var/log/wtmp',
    '700 42:0 d /var/cache/apt/archives/partial',
    '755 0:0 d /run/rcm',
    '755 0:0 d /run/rcm/work',
    '755 42:0 d /var/lib/apt/lists/auxfiles',
  ]);
  const inside = once(['--user=root'], image, ['find', '/run/rcm', '-mindepth', '3']);
  assert.deepEqual(inside, { status: 0, stdout: '', stderr: '' });
});

test('image: it holds what runs and nothing else [NFR-SEC-03]', () => {
  const listed = once([], image, ['find', '/app', '-mindepth', '1', '-printf', '%y %P\\n'])
    .stdout.trim()
    .split('\n');
  const files = listed.map((line) => line.slice(2));
  const under = (folder: string): string[] =>
    files
      .filter((path) => path.startsWith(folder) && !path.slice(folder.length).includes('/'))
      .map((path) => path.slice(folder.length))
      .sort();
  assert.deepEqual(under(''), [
    'apps',
    'node_modules',
    'package.json',
    'packages',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
  ]);
  const links = ['find', '/app', '-type', 'l', '(', '-lname', '/*', '-o', '-xtype', 'l', ')'];
  assert.deepEqual(once([], image, links), { status: 0, stdout: '', stderr: '' });
  const { folders, packages } = needed();
  assert.deepEqual(
    [...under('apps/').map((name) => `apps/${name}`)].concat(
      under('packages/').map((name) => `packages/${name}`),
    ),
    folders,
  );
  // Tests and what helps them, settings and secrets, the tools of the package manager.
  const refused =
    /\.test(-d)?\.|\.map$|(^|\/)test\.[^/]*$|(^|\/)(tests?|__tests__|benchmarks?|examples?|test-support|fixtures|tools|\.git|\.github|\.bin)(\/|$)|(^|\/)\.env|\.(pem|key|crt|p12|pfx)$|(^|\/)(vectors\.json|\.modules\.yaml|\.pnpm-workspace-state[^/]*|lock\.yaml)$/;
  assert.deepEqual(
    files.filter((path) => refused.test(path)),
    [],
  );
  for (const folder of folders) {
    const { name, rcm } = JSON.parse(once([], image, ['cat', `${folder}/package.json`]).stdout) as {
      name: string;
      rcm: { kind: string };
    };
    assert.notEqual(rcm.kind, 'support', name);
  }
  // What the database command reads is there, whole.
  assert.deepEqual(under('packages/schema/'), [
    'bootstrap.sql',
    'function-bodies.json',
    'migrations',
    'node_modules',
    'package.json',
    'src',
  ]);
  assert.deepEqual(
    under('packages/schema/migrations/'),
    readdirSync(join(root, 'packages/schema/migrations')).sort(),
  );

  // What writes migrations and settings is for the repository.
  const written = under('packages/schema/src/');
  assert.ok(written.includes('command.ts'));
  assert.deepEqual(
    written.filter((name) => /^(new|write)-/.test(name)),
    [],
  );

  // The same of the database of the keys, whose command says how it is used and does nothing.
  const ofKeys = ['bootstrap.sql', 'function-bodies.json', 'migrations'];
  assert.deepEqual(under('packages/key-store/'), [
    ...ofKeys,
    'node_modules',
    'package.json',
    'src',
  ]);
  assert.deepEqual(
    under('packages/key-store/migrations/'),
    readdirSync(join(root, 'packages/key-store/migrations')).sort(),
  );
  assert.deepEqual(
    under('packages/key-store/src/').filter((name) => /^(write|deployed)-/.test(name)),
    [],
  );
  assert.deepEqual(once(confined, image, ['node', 'packages/key-store/src/command.ts']), {
    status: 2,
    stdout: '',
    stderr: 'keys: give one word: roles, migrate or check\n',
  });

  // Every package of others is one that the lock file gives to production, and all are.
  const installed = `
    const { readdirSync, readFileSync } = require('node:fs');
    const folders = (path) => readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => path + '/' + entry.name);
    for (const store of folders('node_modules/.pnpm')) {
      if (store.endsWith('/node_modules')) continue;
      for (const at of folders(store + '/node_modules')) {
        for (const place of at.includes('/node_modules/@') ? folders(at) : [at]) {
          const { name, version } = JSON.parse(readFileSync(place + '/package.json', 'utf8'));
          console.log(name + '@' + version);
        }
      }
    }`;
  const found = once([], image, ['node', '--eval', installed]);
  assert.deepEqual([found.status, found.stderr], [0, '']);
  assert.ok(packages.some((name) => name.startsWith('fastify@')));
  assert.deepEqual(found.stdout.trim().split('\n').sort(), packages);

  // And each of them loads: nothing that was left out of one is what it runs.
  const loads = `
    const { readdirSync } = require('node:fs');
    const { createRequire } = require('node:module');
    const { pathToFileURL } = require('node:url');
    const stores = readdirSync('node_modules/.pnpm').filter((name) => name !== 'node_modules');
    (async () => {
      for (const store of stores) {
        const name = store.replace(/^(@?[^@_]+)@.*$/, '$1').replace('+', '/');
        const from = createRequire('/app/node_modules/.pnpm/' + store + '/node_modules/x.js');
        await import(pathToFileURL(from.resolve(name)).href);
        console.log(name);
      }
    })();`;
  const loaded = once([], image, ['node', '--eval', loads]);
  assert.deepEqual([loaded.status, loaded.stderr], [0, '']);
  assert.deepEqual(
    [...new Set(loaded.stdout.trim().split('\n'))].sort(),
    [...new Set(packages.map((name) => name.replace(/@[^@]+$/, '')))].sort(),
  );

  // Nothing that fetches or installs, by its name on the path or anywhere else.
  const programs = 'pnpm npm npx corepack yarn yarnpkg git curl wget apt apt-get dpkg gcc cc make';
  const onPath = `for one in ${programs}; do command -v "$one" || :; done`;
  assert.deepEqual(once([], image, ['sh', '-c', onPath]), { status: 0, stdout: '', stderr: '' });
  const anywhere =
    "find / -xdev -regextype posix-extended -regex '.*/(pnpm|npm|npx|corepack|yarn(-v.*)?|yarnpkg|apt-get|apt-helper|node_modules)'";
  const kept = once(['--user=root'], image, ['sh', '-c', anywhere]).stdout.trim().split('\n');
  assert.deepEqual(
    kept.filter((path) => !path.startsWith('/app/')),
    [],
  );
  // No word of the machine that built it.
  const traces = once(['--user=root'], image, ['grep', '-rlF', context, '/app', '/usr/local/lib']);
  assert.deepEqual(traces, { status: 1, stdout: '', stderr: '' });
});

test("image: the server is ready through the pooler's door, and a scoped read works there [ADR-031]", async () => {
  const server = start('server', [...connectedAs('rcm_application'), published], image);
  await until('the server is ready', 30, async () => (await isReady(server)) === 200);

  const script = '/app/apps/api/src/test-support/scoped-read.ts';
  const read = once(
    [
      ...connectedAs('rcm_application'),
      `--env=TEST_TOKEN=${token}`,
      `--volume=${join(import.meta.dirname, 'test-support/scoped-read.ts')}:${script}:ro`,
    ],
    image,
    ['node', script],
  );
  assert.deepEqual([read.status, read.stderr], [0, '']);
  assert.deepEqual(JSON.parse(read.stdout), {
    firms: { opened: true, value: [{ id: firm }] },
    written: 'denied',
    nobody: { opened: false },
  });

  // The certificate of another role: as the user of the image, who cannot even read it, and
  // as the one who can, whom the pooler turns away.
  for (const user of ['node', String(numbers.rcm_emergency)]) {
    const wrong = start(
      'wrong',
      [...connectedAs('rcm_emergency'), `--user=${user}`, published],
      image,
    );
    await answers(wrong);
    const earlier = logOf(pooler).length;
    assert.equal(await isReady(wrong), 503, user);
    if (user !== 'node') {
      // Its log reaches the container's a moment after its answer.
      await until('the pooler logs the certificate of another role', 20, () =>
        logOf(pooler).slice(earlier).includes('certificate name mismatch'),
      );
    }
    assert.equal((await ask(wrong, '/healthz'))?.status, 200, user);
    await stopped(wrong);
  }

  run(['stop', pooler]);
  await until('the server is not ready', 30, async () => (await isReady(server)) === 503);
  assert.equal((await ask(server, '/healthz'))?.status, 200);
  run(['start', pooler]);
  await until('the server is ready again', 60, async () => (await isReady(server)) === 200);
  await stopped(server);
});

test('image: with our origin and the secret of the certificates it lets a page of ours in, and without them nobody [SR-P1-002, LD-215]', async () => {
  const proofs = makeVolume('proofs');
  const made = once(
    ['--user=root', '--network=none', `--volume=${proofs}:/certificates`],
    databaseImage,
    ['rcm-certificates', '/certificates', '--pooler-names', poolerName].concat(
      Object.entries(numbers).flatMap(([role, number]) => ['--owner', `${role}=${String(number)}`]),
      ['--together', 'rcm_application,rcm_resolve'],
      ['--identity', 'api=1000', '--proof-secret', 'api'],
    ),
  );
  assert.equal(made.status, 0, made.stderr);
  const call = async (
    server: string,
    headers: Record<string, string>,
  ): Promise<[number, unknown]> => {
    const url = `http://127.0.0.1:${String(portOf(server, 4100))}/api/op/any.thing`;
    const answer = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{}',
    });
    return [answer.status, ((await answer.json()) as { answer: string }).answer];
  };
  const page = { 'sec-fetch-site': 'same-origin', cookie: `__Host-sid=${token}` };

  const withSessions = [
    ...connectedAs('rcm_application'),
    `--mount=type=volume,src=${proofs},dst=/run/rcm/identity,volume-subpath=id_api,readonly`,
    '--env=RCM_ORIGIN=https://hub.invented.example',
    '--env=RCM_PROOF_SECRET_FILE=/run/rcm/identity/proof.secret',
  ];
  // Without the way to ask whose session a token names it does not start.
  const alone = once(withSessions, image, ['node', 'apps/api/src/main.ts']);
  assert.equal(alone.status, 1);
  assert.match(alone.stdout + alone.stderr, /setting\.rcm_resolve_database_url/);
  const gated = start('gated', [...withSessions, ...resolving(), published], image);
  await until('the server is ready', 30, async () => (await isReady(gated)) === 200);
  const address = `http://127.0.0.1:${String(portOf(gated, 4100))}/api/session/proof`;
  const given = await fetch(address, { headers: page });
  const { proof } = (await given.json()) as { proof: string };
  assert.match(proof, /^[\w-]{43}$/);
  // `fetch` sends neither of the two headers by itself.
  assert.deepEqual(await call(gated, { cookie: page.cookie, 'x-request-proof': proof }), [
    403,
    'refused',
  ]);
  assert.deepEqual(await call(gated, page), [403, 'proof_stale']);
  // The dispatcher alone knows that there is no such operation, and says it to a live session.
  const whole = { ...page, 'x-request-proof': proof };
  assert.deepEqual(await call(gated, whole), [404, 'not_found']);
  for (const kept of [token, proof]) assert.equal(logOf(gated).includes(kept), false);
  // A session that is none is told before the type of the body is looked at: the resolver of the
  // settings said so, for the opener is asked after it.
  const unknown = { ...page, cookie: `__Host-sid=${'A'.repeat(43)}` };
  const other = (await (await fetch(address, { headers: unknown })).json()) as { proof: string };
  assert.deepEqual(
    await call(gated, { ...unknown, 'x-request-proof': other.proof, 'content-type': 'text/xml' }),
    [401, 'signed_out'],
  );
  await stopped(gated);

  // Nor does a word of the tests in its environment open another way: their header is nothing.
  const plain = start(
    'plain',
    [...connectedAs('rcm_application'), '--env=TEST_OPERATIONS=product', published],
    image,
  );
  await until('the server is ready', 30, async () => (await isReady(plain)) === 200);
  assert.deepEqual(await call(plain, whole), [401, 'signed_out']);
  assert.deepEqual(await call(plain, { 'x-sample-token': token }), [401, 'signed_out']);
  await stopped(plain);
});

test('image: as the first process of its container it answers, and stops when told [ADR-001]', async () => {
  const { status, seconds, log } = await asDeployed(
    'deployed',
    [...connectedAs('rcm_application'), published],
    image,
    [],
    async (server) => {
      await until('the server is ready', 30, async () => (await isReady(server)) === 200);
      assert.deepEqual(await ask(server, '/healthz'), {
        status: 200,
        body: { status: 'ok', build },
      });
      assert.equal(
        run(['exec', server, 'cat', '/proc/1/cmdline']),
        'node\0apps/api/src/main.ts\0',
        'nothing stands before it',
      );
    },
  );
  assert.equal(status, 0, log);
  // The longest a stop of the server lasts is 23 seconds, and it is ended by force after 30.
  assert.ok(seconds < 25, `it took ${String(seconds)} s`);
  const last = JSON.parse(log.trimEnd().split('\n').at(-1) ?? '') as { code: unknown };
  assert.equal(last.code, 'service.stop');
});

test('image: roles, migrate and check run from it over the socket [LD-171]', () => {
  // The first run was that of `before`.
  assert.deepEqual(command(postgres, 'roles', ...superuser), {
    status: 0,
    stdout: 'roles: applied\n',
    stderr: '',
  });
  assert.deepEqual(command(release, 'migrate', ...migration), {
    status: 0,
    stdout: 'migrate: nothing to apply\n',
    stderr: '',
  });
  const clean = { status: 0, stdout: 'check: no difference\n', stderr: '' };
  assert.deepEqual(command(postgres, 'check', ...superuser), clean);

  // The number of the superuser is not the migration's: the database does not let it be that
  // role, and the command does not migrate as the role it is.
  assert.equal(command(postgres, 'migrate', ...migration).status, 3);
  assert.deepEqual(command(postgres, 'migrate', migration[0], 'postgres'), {
    status: 2,
    stdout: '',
    stderr: 'migrate: RCM_DATABASE_MIGRATION_URL must name the role rcm_migration\n',
  });
  assert.equal(command(release, 'check', ...superuser).status, 3);
  assert.equal(command(numbers.rcm_application, 'check', ...superuser).status, 3);

  sql('CREATE TABLE identity.by_hand (id integer)');
  const changed = command(postgres, 'check', ...superuser);
  assert.deepEqual([changed.status, changed.stdout], [1, '']);
  assert.match(changed.stderr, /identity\.by_hand/);
  sql('DROP TABLE identity.by_hand');
  assert.deepEqual(command(postgres, 'check', ...superuser), clean);
});

test('image: the stack loads a shipped table from standard input, shows it and releases it [FR-P6-057, SR-B11-09, LD-182]', async () => {
  const file = join(root, 'deploy/compose.yaml');
  const values = {
    RCM_DATABASE_IMAGE: databaseImage,
    RCM_APPLICATION_IMAGE: image,
    RCM_BUILD: build,
    RCM_PROXY_NETWORK: network,
  };
  const project = stacks.project(file, values);
  const works = (...words: string[]): string => {
    const { status, stdout, stderr } = project.compose(...words);
    assert.equal(status, 0, stderr);
    return stdout;
  };
  /** As an operator runs it on the server, a file on its input: `... rcm-tables load < file`. */
  const cli = process.env.CONTAINER_CLI ?? 'docker';
  const env = { ...process.env, ...values };
  const line = (words: string[], ...options: string[]): string[] => [
    ...['compose', `--project-name=${project.name}`, `--file=${file}`, 'run', '--rm', '-T'],
    ...options,
    'rcm-tables',
    ...words,
  ];
  const command = (words: string[], input = '', ...options: string[]): Ended => {
    const { status, stdout, stderr } = spawnSync(cli, line(words, ...options), {
      encoding: 'utf8',
      env,
      input,
      timeout: 120_000,
    });
    return { status: status ?? -1, stdout, stderr };
  };
  works('up', '--detach', '--wait', 'rcm-database');
  works('run', '--rm', 'rcm-roles');
  works('run', '--rm', 'rcm-migrate');

  const [person, second] = ['0a', '0b'].map((end) => `0193a000-0000-7000-8000-0000000000${end}`);
  const by = ['--by', String(person)];
  const lines = ['list 2027 invented_2027', 'day 2027-01-01', 'day 2027-07-05', ''].join('\n');
  const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
  const bundle = JSON.stringify({
    manifest: {
      table: 'holiday_list',
      version: 1,
      owner: person,
      source: 'An invented list',
      applies_from: '2027-01-01',
      covers_from: null,
      covers_to: null,
      sha256: sha256(lines),
    },
    content: {
      lists: [{ year: 2027, item_key: 'invented_2027', days: ['2027-01-01', '2027-07-05'] }],
    },
  });
  // The lines as the migration describes them, written by hand.
  const stored = [
    ...['operator table version 1', 'table holiday_list', 'version 1', `owner ${String(person)}`],
    ...['source 16:An invented list', 'applies_from 2027-01-01', 'covers_from -', 'covers_to -'],
    lines,
  ].join('\n');
  const hash = sha256(stored);
  const told = `applies_from 2027-01-01 covers every day days 2 prepared_by ${String(person)}`;

  // Without a word it is told how it is used, and a file that is too large is not swallowed.
  const unsaid = command([], bundle);
  assert.deepEqual([unsaid.status, unsaid.stdout], [2, '']);
  assert.match(unsaid.stderr, /release <version> --by <uuid> --sha256/);
  const large = command(['load', ...by], ' '.repeat(3_000_001));
  assert.deepEqual([large.status, large.stdout], [1, '']);
  assert.match(large.stderr, /^load: not_a_bundle bundle: is larger than 3 MB$/m);

  // One that is told to stop ends, as the first process of its container too: nothing is
  // stored, whatever its input still brings.
  const name = stacks.madeName('stopped');
  const stopped = spawn(cli, line(['load', ...by], `--name=${name}`), {
    env,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  stacks.programs.add(stopped);
  stopped.stdin.on('error', () => undefined);
  stopped.stdin.write(bundle);
  try {
    // Told again until it hears: a signal that comes before the program listens is lost.
    await until('the load ends', 30, () => {
      stacks.attempted(['kill', '--signal=TERM', name]);
      return stopped.exitCode !== null;
    });
  } finally {
    stopped.stdin.end();
  }
  assert.equal(stopped.exitCode, 143);
  const none = command(['show']);
  assert.deepEqual([none.status, none.stdout], [0, ''], none.stderr);

  for (const [words, input, answer] of [
    [['load', ...by], bundle, `loaded holiday_list version 1 sha256 ${hash}\n`],
    [['show'], '', `version 1 draft ${told} released_by -\n`],
    [
      ['show', '1'],
      '',
      `${stored.replace('An invented list', '\n  | An invented list')}sha256 ${hash}\n`,
    ],
    [['release', '1', '--by', String(second), '--sha256', hash], '', 'released\n'],
    [['show'], '', `version 1 released ${told} released_by ${String(second)}\n`],
  ] as const) {
    const { status, stdout, stderr } = command([...words], input);
    assert.deepEqual([status, stdout], [0, answer], stderr);
  }

  // As the superuser's number, or as the server's, the database lets it in as nobody.
  for (const user of ['999:1100', '1000:1100']) {
    const { status, stdout, stderr } = command(['show'], '', `--user=${user}`);
    assert.deepEqual([status, stdout], [3, ''], user);
    assert.match(stderr, /show: the database answered with the error 28000/, user);
  }
  // Made and not started, so that it can be looked at: held as the other commands are.
  works('--profile=release', 'create', 'rcm-tables');
  const { Config, HostConfig, Mounts } = JSON.parse(
    run(['inspect', '--format={{json .}}', project.of('rcm-tables')]),
  ) as {
    Config: Record<string, unknown>;
    HostConfig: Record<string, unknown>;
    Mounts: Record<string, unknown>[];
  };
  assert.deepEqual(
    [Config.User, Config.OpenStdin, Config.Tty, Config.Entrypoint],
    ['1102:1100', true, false, ['node', 'packages/shipped-tables/src/command.ts']],
  );
  assert.deepEqual(
    [HostConfig.NetworkMode, HostConfig.ReadonlyRootfs, HostConfig.Memory, HostConfig.CapDrop],
    ['none', true, 256 * 1024 ** 2, ['ALL']],
  );
  assert.deepEqual(
    Mounts.map(({ Name, Destination, RW }) => [Name, Destination, RW]),
    [[`${project.name}_socket`, inside.socket, false]],
  );
});

test('publish: the built server refuses an operation call without a session, by the list [LD-169]', async () => {
  const registry = await startRegistry(suite);
  const copy = committedCopy(suite);
  const prefix = `own/${madeName('repository')}`;
  const ended = await publish(suite, copy, {
    RCM_REGISTRY: registry.address,
    RCM_IMAGE_PREFIX: prefix,
    RCM_COMMIT: copy.commit,
    RCM_REGISTRY_USER: registry.user,
    RCM_REGISTRY_TOKEN: registry.token,
  });
  assert.deepEqual([ended.status, ended.stderr], [0, '']);
  // As a server gets it: from the registry, by its digest.
  const application = ended.stdout.split('\n')[1] ?? '';
  for (const name of ['database', 'application']) {
    run(['image', 'rm', '--force', `${registry.address}/${prefix}/${name}:${copy.commit}`]);
  }
  const login = ['--config', makeFolder()];
  run(
    [...login, 'login', `--username=${registry.user}`, '--password-stdin', registry.address],
    registry.token,
  );
  run([...login, 'pull', '--quiet', application]);

  const server = start('published', [...connectedAs('rcm_application'), published], application);
  await until('the server is ready', 30, async () => (await isReady(server)) === 200);
  assert.deepEqual((await ask(server, '/healthz'))?.body, { status: 'ok', build: copy.commit });
  const answer = await fetch(`http://127.0.0.1:${String(portOf(server, 4100))}/api/op/any.thing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(answer.status, 401);
  assert.equal(answer.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await answer.json(), { answer: 'signed_out', words: 'You are not signed in.' });
  await stopped(server);
});

/** Told to stop, it ends by itself and well, and what it logged names no address. */
async function stopped(server: string): Promise<void> {
  assert.equal(
    run(['inspect', '--format={{.HostConfig.Memory}} {{.HostConfig.ReadonlyRootfs}}', server]),
    `${String(256 * 1024 ** 2)} true\n`,
  );
  run(['kill', '--signal=TERM', server]);
  // The longest a stop of the server lasts: see `defaultStopLimit`.
  await until('the server ends', 23, () => exitOf(server).startsWith('exited'));
  assert.equal(exitOf(server), 'exited 0');
  const log = logOf(server);
  assert.match(log, /service\.start[^]*service\.stop/);
  assert.doesNotMatch(log, /postgres:|rcm-pooler|certificates|client\.(crt|key)/);
  assert.equal(mentionsPort(log, 6432), false, 'the port of the pooler was written');
}

/** What the lock file gives to production, by its own words: our folders, others' packages. */
interface Needed {
  folders: string[];
  packages: string[];
}
type Tree = Map<string, Tree | string>;

/** The lock file as nested names: enough of YAML for how pnpm writes it. */
function treeOf(text: string): Tree {
  const top: Tree = new Map();
  const path: Tree[] = [top];
  for (const line of text.split('\n')) {
    const [, space = '', name = '', value = ''] = /^( *)(.+?):(?: (.*))?$/.exec(line) ?? [];
    if (name === '') continue;
    const depth = space.length / 2;
    const inner: Tree = new Map();
    path[depth]?.set(name.replaceAll("'", ''), value === '' ? inner : value);
    path[depth + 1] = inner;
  }
  return top;
}

function needed(): Needed {
  const whole = treeOf(readText('pnpm-lock.yaml'));
  const branch = (tree: Tree, name: string): Tree => {
    const found = tree.get(name);
    return found instanceof Map ? found : new Map<string, Tree | string>();
  };
  const text = (value: Tree | string | undefined): string =>
    typeof value === 'string' ? value : '';
  const [importers, snapshots] = [branch(whole, 'importers'), branch(whole, 'snapshots')];
  const folders = new Set([
    'apps/api',
    'apps/keys',
    'apps/taker',
    'apps/runner',
    'packages/schema',
    'packages/shipped-tables',
    'packages/key-store',
  ]);
  const keys = new Set<string>();
  // A set gives what is added to it while it is walked.
  for (const folder of folders) {
    for (const [name, entry] of branch(branch(importers, folder), 'dependencies')) {
      const version = entry instanceof Map ? text(entry.get('version')) : '';
      if (version.startsWith('link:')) folders.add(join(folder, version.slice('link:'.length)));
      else keys.add(`${name}@${version}`);
    }
  }
  for (const key of keys) {
    assert.ok(snapshots.has(key), key);
    for (const kind of ['dependencies', 'optionalDependencies']) {
      for (const [name, version] of branch(branch(snapshots, key), kind)) {
        keys.add(`${name}@${text(version)}`);
      }
    }
  }
  const packages = new Set([...keys].map((key) => key.replace(/\(.*$/, '')));
  return { folders: [...folders].sort(), packages: [...packages].sort() };
}
