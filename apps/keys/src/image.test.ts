import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import {
  containers,
  databaseOptions,
  inside,
  pins,
  poolerOptions,
  until,
  type Ended,
} from '@rcm/test-db';
import { ask, callId, type Place } from './test-support/caller.ts';
import { workshop } from './test-support/certificates.ts';

const suite = containers('rcm-kse');
const {
  asDeployed,
  attempted,
  buildContext,
  buildImage,
  exitOf,
  isHealthy,
  logOf,
  madeName,
  makeNetwork,
  makeVolume,
  once,
  portOf,
  removeAll,
  run,
  start,
} = suite;
const shop = workshop();
after(() => {
  shop.remove();
  removeAll();
});

const build = 'a1b2c3d4e5f6';
const [databaseName, poolerName] = ['rcm-database', 'rcm-pooler'];
/** The number of the key service holds its certificate for the pooler, and its root. */
const numbers = {
  rcm_application: 2001,
  rcm_resolve: 2008,
  rcm_emergency: 2002,
  rcm_queue: 2004,
  rcm_job_interactive: 2005,
  rcm_job_normal: 2006,
  rcm_job_bulk: 2007,
  rcm_key_service: 2003,
};
const files = '/run/rcm/keys';
const authority = shop.authority();
const own = authority.issue('/CN=localhost');
const api = authority.issue('/CN=id.api');
const rootKey = randomBytes(32);
const [firm, other] = ['0a', '0b'].map((end) => `0193a000-0000-7000-8000-0000000000${end}`);

let image: string;
let databaseImage: string;
let network: string;
let volumes: Record<'data' | 'socket' | 'certificates' | 'foreign' | 'files', string>;
let database: string;
let pooler: string;

/** As the product runs its containers: no right to spare, and no place to write but `/tmp`. */
const confined = [
  '--read-only',
  '--tmpfs=/tmp:size=16m',
  '--memory=192m',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--ipc=none',
];
const certificatesIn = (volume: string): void => {
  const owners = Object.entries(numbers).flatMap(([role, number]) => [
    '--owner',
    `${role}=${String(number)}`,
  ]);
  const { status, stderr } = once(
    ['--user=root', '--network=none', `--volume=${volume}:/certificates`],
    databaseImage,
    ['rcm-certificates', '/certificates', '--pooler-names', poolerName, ...owners],
  );
  assert.equal(status, 0, stderr);
};
/** A word of the command of the keys' database, over the socket. */
const command = (user: number, word: string, address: string): Ended =>
  once(
    [
      ...confined,
      `--user=${String(user)}:${String(pins.groups.rcm_socket)}`,
      '--network=none',
      `--volume=${volumes.socket}:${inside.socket}`,
      `--env=${address}?host=${inside.socket}`,
    ],
    image,
    ['node', 'packages/key-store/src/command.ts', word],
  );
const startPooler = (certificates: string): string =>
  start(
    'pooler',
    [...poolerOptions(network, certificates, volumes.socket), `--network-alias=${poolerName}`],
    databaseImage,
    'rcm-pooler',
  );

before(async () => {
  databaseImage = buildImage('database', buildContext('database'));
  image = buildImage('application', buildContext('application'), `--build-arg=BUILD=${build}`);
  network = makeNetwork();
  volumes = {
    data: makeVolume('data'),
    socket: makeVolume('socket'),
    certificates: makeVolume('certificates'),
    foreign: makeVolume('foreign'),
    files: makeVolume('files'),
  };
  certificatesIn(volumes.certificates);
  certificatesIn(volumes.foreign);
  // The files of the door and the root, which their owner alone reads.
  const write = `
    const { chownSync, writeFileSync } = require('node:fs');
    const files = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    for (const [name, text] of Object.entries(files)) {
      writeFileSync('${files}/' + name, text, { mode: 0o400 });
      chownSync('${files}/' + name, ${String(numbers.rcm_key_service)}, 0);
    }`;
  const written = once(
    ['--user=root', '--network=none', `--volume=${volumes.files}:${files}`],
    image,
    ['node', '--eval', write],
    JSON.stringify({
      'server.crt': own.cert,
      'server.key': own.key,
      'authority.crt': authority.cert,
      root: `1 ${rootKey.toString('hex')}\n`,
    }),
  );
  assert.deepEqual([written.status, written.stderr], [0, '']);

  database = start(
    'database',
    [...databaseOptions(network, volumes.data, volumes.socket), `--network-alias=${databaseName}`],
    databaseImage,
    'rcm-database',
  );
  pooler = startPooler(volumes.certificates);
  await until('both are healthy', 60, () => isHealthy(database) && isHealthy(pooler));
  const { postgres, rcm_keys_release: release } = pins.users;
  for (const { status, stderr } of [
    command(
      postgres,
      'roles',
      'RCM_KEYS_DATABASE_SUPERUSER_URL=postgres://postgres@localhost/postgres',
    ),
    command(
      release,
      'migrate',
      'RCM_KEYS_DATABASE_MIGRATION_URL=postgres://rcm_keys_migration@localhost/rcm_keys',
    ),
  ]) {
    assert.deepEqual([status, stderr], [0, '']);
  }
});

const address =
  `postgres://rcm_key_service@${poolerName}:6432/rcm_keys?sslmode=verify-full` +
  Object.entries({ sslrootcert: 'authority.crt', sslcert: 'client.crt', sslkey: 'client.key' })
    .map(([name, file]) => `&${name}=${inside.certificates}/${file}`)
    .join('');
/** What both programs are given. */
const ofBoth = (): string[] => [
  ...confined,
  `--user=${String(numbers.rcm_key_service)}`,
  `--network=${network}`,
  `--mount=type=volume,src=${volumes.certificates},dst=${inside.certificates},volume-subpath=rcm_key_service,readonly`,
  `--volume=${volumes.files}:${files}:ro`,
  `--env=RCM_KEYS_DATABASE_URL=${address}`,
  `--env=RCM_KEYS_ROOT_FILE=${files}/root`,
];
const ofDoor = [
  '--env=RCM_KEYS_PORT=4200',
  `--env=RCM_KEYS_SERVER_CERTIFICATE=${files}/server.crt`,
  `--env=RCM_KEYS_SERVER_KEY=${files}/server.key`,
  `--env=RCM_KEYS_AUTHORITY=${files}/authority.crt`,
  '--publish=127.0.0.1::4200',
  '--publish=127.0.0.1::4100',
];

/** The status of a path of the health door, asked for where it listens. */
const health = (name: string, path: string): string =>
  run([
    ...['exec', name, 'node', '--eval'],
    `fetch('http://127.0.0.1:4100${path}').then(({ status }) => console.log(status))`,
  ]).trim();
const codesOf = (log: string): string[] =>
  log
    .trimEnd()
    .split('\n')
    .map((line) => (JSON.parse(line) as { code: string }).code);

test('key image: the service runs from it as the first process, is healthy, gives a key and logs none [LD-187, NFR-KEY-05]', async () => {
  const secrets: Uint8Array[] = [rootKey];
  const { status, seconds, log } = await asDeployed(
    'keys',
    [...ofBoth(), ...ofDoor],
    image,
    ['node', 'apps/keys/src/main.ts'],
    async (name) => {
      // It waits for the key of the platform, and is alive meanwhile.
      await until('it waits', 30, () => logOf(name).includes('keys.no_platform'));
      await until('it is healthy', 40, () => isHealthy(name));
      assert.deepEqual([health(name, '/healthz'), health(name, '/readyz')], ['200', '503']);
      const made = once(ofBoth(), image, ['node', 'apps/keys/src/init.ts']);
      assert.deepEqual(made, { status: 0, stdout: 'init: made\n', stderr: '' });
      await until('it is ready', 20, () => health(name, '/readyz') === '200');
      assert.equal(run(['exec', name, 'cat', '/proc/1/cmdline']).replaceAll('\0', ''), 'rcm-keys');
      // Nobody outside the container reaches its health.
      const outside = `http://127.0.0.1:${String(portOf(name, 4100))}/healthz`;
      await assert.rejects(fetch(outside, { signal: AbortSignal.timeout(5000) }));

      const place: Place = { port: portOf(name, 4200), ca: authority.cert };
      const said = async (asked: object): Promise<unknown> => {
        const { id, ...answer } = (await ask(place, api, asked)).body as Record<string, unknown>;
        assert.equal(id, callId);
        return answer;
      };
      const unavailable = { ok: false, reason: 'unavailable' };
      const fetching = { operation: 'leaf.fetch', firm };
      assert.deepEqual(await said({ operation: 'firm.create', firm }), { ok: true });
      const fetched = (await said(fetching)) as Record<
        'data' | 'hash',
        { keys: { key: string }[] }
      >;
      for (const kind of ['data', 'hash'] as const) {
        const bytes = Buffer.from(fetched[kind].keys[0]?.key ?? '', 'base64');
        assert.equal(bytes.length, 32);
        secrets.push(bytes);
      }

      // The pooler goes away and comes back, and the service is the same.
      run(['stop', pooler]);
      assert.deepEqual(await said(fetching), unavailable);
      await until('it is told', 20, () => logOf(name).includes('"why":"away"'));
      // In its place stands one that our authority did not sign.
      const strange = startPooler(volumes.foreign);
      await until('the other is healthy', 60, () => isHealthy(strange));
      await until('it is not ready', 30, () => health(name, '/readyz') === '503');
      assert.deepEqual(await said({ operation: 'firm.create', firm: other }), unavailable);
      assert.equal(health(name, '/healthz'), '200');
      run(['rm', '--force', strange]);
      run(['start', pooler]);
      await until('it is ready again', 60, () => health(name, '/readyz') === '200');
      assert.deepEqual(await said(fetching), fetched);
      assert.deepEqual(await said({ operation: 'firm.create', firm: other }), { ok: true });

      // The bytes of the log as they are, and not as a text that was made of them.
      const cli = process.env.CONTAINER_CLI ?? 'docker';
      const { stdout, stderr } = spawnSync(cli, ['logs', name]);
      const bytes = Buffer.concat([stdout, stderr]);
      assert.ok(bytes.includes(String(firm)), 'the control: it is the log of these calls');
      for (const secret of secrets) {
        const raw = Buffer.from(secret);
        const [hex, text, url] = [
          raw.toString('hex'),
          raw.toString('base64').slice(0, 42),
          raw.toString('base64url').slice(0, 42),
        ];
        for (const form of [raw, hex, hex.toUpperCase(), text, url]) {
          assert.ok(!bytes.includes(form), 'a key is in the log');
        }
      }
    },
  );
  assert.equal(status, 0, log);
  assert.ok(seconds < 8, `it took ${String(seconds)} s`);
  const codes = codesOf(log);
  assert.deepEqual(codes.slice(0, 3), ['service.start', 'keys.no_platform', 'keys.ready']);
  assert.equal(codes.at(-1), 'service.stop');
  assert.equal(codes.filter((code) => code === 'service.start').length, 1);
  // It was away, and then it was another than ours.
  const reasons = [...log.matchAll(/"code":"database\.unreachable","why":"(\w+)"/g)];
  const whys = reasons.map(([, why]) => why).filter((why) => why !== 'unknown');
  assert.deepEqual([whys[0], whys.includes('not_believed')], ['away', true], whys.join());
});

test('key image: it holds what the three programs run and nothing of their tests [LD-187, NFR-SEC-03]', () => {
  const listed = once([], image, [
    'find',
    'apps/keys',
    '-type',
    'f',
    '-not',
    '-path',
    '*/node_modules/*',
  ]);
  assert.deepEqual(listed.stdout.trim().split('\n').sort(), [
    'apps/keys/package.json',
    ...[
      ...['answer', 'door', 'health', 'identities', 'init-run', 'init', 'main', 'request'],
      ...['root-file', 'root-run', 'root', 'serve', 'service', 'settings', 'sink'],
    ].map((name) => `apps/keys/src/${name}.ts`),
  ]);
  // Without their settings, or their word, they say so and end.
  for (const [program, said] of [
    ['main', /"code":"setting\.rcm_keys_database_url"/],
    ['init', /^init: set RCM_KEYS_DATABASE_URL/],
    ['root', /^root: give the one word make\n$/],
  ] as const) {
    const { status, stdout } = once(confined, image, ['node', `apps/keys/src/${program}.ts`]);
    assert.equal(status, program === 'root' ? 2 : 1);
    assert.match(stdout, said);
  }
  assert.equal(attempted(['container', 'inspect', pooler]).status, 0, 'the control');
});

/**
 * Holds a program at the moment it begins to load this file, until the test lets it go. It
 * holds the only thread, as the load itself does, and so needs no time to be hit.
 */
const heldAt = (file: string): string => {
  const hold = `
    import { existsSync, writeSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    const rest = new Int32Array(new SharedArrayBuffer(4));
    registerHooks({
      load(url, context, next) {
        if (url.endsWith('/${file}')) {
          writeSync(1, 'held\\n');
          while (!existsSync('/tmp/go')) Atomics.wait(rest, 0, 0, 20);
        }
        return next(url, context);
      },
    });`;
  return `--env=NODE_OPTIONS=--import=data:text/javascript,${encodeURIComponent(hold)}`;
};
const signals = [
  ['SIGTERM', 143],
  ['SIGINT', 130],
] as const;
/** How long a program may take that ends by itself. Then it is killed, as a stop does it. */
const patience = 30;

/**
 * What becomes of a first process that is given a signal as soon as this is so: how it ended,
 * and all it wrote. If it was held, it goes on after the signal.
 */
async function told(
  signal: string,
  options: string[],
  command: string[],
  isThere: (name: string) => boolean,
): Promise<[string, string]> {
  const name = madeName('told');
  try {
    run(['run', '--detach', `--name=${name}`, ...options, image, ...command]);
    await until('it is there', 60, () => isThere(name));
    run(['kill', `--signal=${signal}`, name]);
    attempted(['exec', name, 'touch', '/tmp/go']);
    await until('it ends', patience, () => exitOf(name).startsWith('exited')).catch(() => {
      attempted(['kill', name]);
    });
    return [exitOf(name), logOf(name)];
  } finally {
    attempted(['container', 'rm', '--force', '--volumes', name]);
  }
}

test('key image: each program that is told to stop while it loads ends by itself, and begins nothing [NFR-AVL, LD-169]', async () => {
  const ends: Record<string, [string, string]> = {};
  const expected: typeof ends = {};
  for (const [program, held, options] of [
    ['apps/api/src/main.ts', 'api/src/serve.ts', confined],
    ['apps/keys/src/main.ts', 'keys/src/serve.ts', [...ofBoth(), ...ofDoor]],
    ['apps/keys/src/init.ts', 'init-run.ts', ofBoth()],
    ['apps/keys/src/root.ts', 'root-run.ts', confined],
    ['apps/api/src/release.ts', 'release-run.ts', confined],
    ['packages/schema/src/command.ts', 'schema/src/command-run.ts', confined],
    ['packages/key-store/src/command.ts', 'target.ts', confined],
    ['packages/shipped-tables/src/command.ts', 'shipped-tables/src/command-run.ts', confined],
  ] as const) {
    for (const [signal, status] of signals) {
      const which = `${program} ${signal}`;
      ends[which] = await told(signal, [...options, heldAt(held)], ['node', program], (name) =>
        logOf(name).includes('held'),
      );
      expected[which] = [`exited ${String(status)}`, 'held\n'];
    }
  }
  assert.deepEqual(ends, expected);
});

test('key image: a command of a release that waits for its database ends when it is told to stop [NFR-AVL, LD-181]', async () => {
  // It takes the connection and says nothing.
  const silent = start(
    'silent',
    [...confined, `--network=${network}`, '--network-alias=silent'],
    image,
    ...['node', '--eval'],
    `require('node:net').createServer((socket) => {
       socket.on('error', () => undefined);
       console.log('taken');
     }).listen(5432, () => console.log('listening'));`,
  );
  await until('it listens', 30, () => logOf(silent).includes('listening'));
  const taken = (): number => logOf(silent).split('taken').length;
  const ends: Record<string, [string, string]> = {};
  const expected: typeof ends = {};
  for (const [program, variable, role, database] of [
    ['packages/schema', 'RCM_DATABASE_SUPERUSER_URL', 'postgres', 'rcm'],
    ['packages/key-store', 'RCM_KEYS_DATABASE_SUPERUSER_URL', 'postgres', 'rcm_keys'],
    ['apps/api', 'RCM_DATABASE_MIGRATION_URL', 'rcm_migration', 'rcm'],
  ] as const) {
    for (const [signal, status] of signals) {
      const before = taken();
      const file = program === 'apps/api' ? 'release' : 'command';
      const options = [
        ...confined,
        `--network=${network}`,
        `--env=${variable}=postgres://${role}@silent/${database}`,
      ];
      const which = `${program} ${signal}`;
      const command = ['node', `${program}/src/${file}.ts`, 'check'];
      ends[which] = await told(signal, options, command, () => taken() > before);
      expected[which] = [`exited ${String(status)}`, ''];
    }
  }
  assert.deepEqual(ends, expected);
});
