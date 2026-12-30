import assert from 'node:assert/strict';
import { createSecretKey, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import {
  containers,
  databaseOptions,
  inside,
  nodeImage,
  pins,
  poolerOptions,
  until,
  type Ended,
} from '@rcm/test-db';
import { logins } from '@rcm/schema';
import { Client, type ClientConfig, type QueryConfig } from 'pg';
import { keyLogins, keyStore, openKeyDatabase, type KeyStore, type Root } from './index.ts';
import { a1, firmA, token } from './test-support/keys.ts';

// The database image as it is built, with both databases on it, and the store at its door.
const {
  attempted,
  buildContext,
  buildImage,
  isHealthy,
  logOf,
  makeFolder,
  makeNetwork,
  makeVolume,
  once,
  portOf,
  removeAll,
  run,
  start,
} = containers('rcm-kdp');
const root = resolve(import.meta.dirname, '../../..');

/** The numbers that hold the certificates of the pooled roles. */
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
type Role = keyof typeof numbers;
const service = 'rcm_key_service';

interface Pair {
  ca: string;
  cert: string;
  key: string;
}
let image: string;
let network: string;
let volumes: { data: string; socket: string; certificates: string; foreign: string };
let database: string;
let pooler: string;
let pairs: Record<Role, Pair>;
/** The same names from an authority that the pooler does not know. */
let foreign: Pair;
/** What a caller heard at the door before there was a database of the keys. */
let early: { answer: string; isHealthy: boolean; application: string; startedAt: string };

const certificatesIn = (volume: string): void => {
  const owners = Object.entries(numbers).flatMap(([role, number]) => [
    '--owner',
    `${role}=${String(number)}`,
  ]);
  const { status, stderr } = once(
    ['--user=root', '--network=none', `--volume=${volume}:/certificates`],
    image,
    ['rcm-certificates', '/certificates', '--pooler-names', 'localhost', ...owners],
  );
  assert.equal(status, 0, stderr);
};
const pairIn = (volume: string, role: Role): Pair => {
  const read = (file: string): string =>
    once(['--user=root', '--network=none', `--volume=${volume}:/certificates:ro`], image, [
      'cat',
      `/certificates/${role}/${file}`,
    ]).stdout;
  return { ca: read('authority.crt'), cert: read('client.crt'), key: read('client.key') };
};

const psql = (container: string, user: string, role: string, name: string, text: string): Ended =>
  attempted(
    ['exec', '--interactive', `--user=${user}`, container, 'psql', `--host=${inside.socket}`]
      .concat(['--no-psqlrc', '--no-password', '--quiet', '--tuples-only', '--no-align'])
      .concat(['--set=ON_ERROR_STOP=1', `--username=${role}`, `--dbname=${name}`]),
    text,
  );
/** As the superuser, on the socket. */
const sql = (text: string, name = 'postgres'): string => {
  const { status, stdout, stderr } = psql(database, 'postgres', 'postgres', name, text);
  assert.equal(status, 0, stderr);
  return stdout.trim();
};

/** A word of the command of a database, as the user and with the address that a release gives. */
const command = (
  program: string,
  word: string,
  user: 'postgres' | 'rcm_keys_release',
  [variable, role, name]: [string, string, string],
): Ended =>
  once(
    [
      `--user=${String(pins.users[user])}:${String(pins.groups.rcm_socket)}`,
      '--network=none',
      `--volume=${volumes.socket}:${inside.socket}`,
      `--volume=${root}:/work:ro`,
      `--env=${variable}=postgres://${role}@localhost/${name}?host=${inside.socket}`,
    ],
    nodeImage,
    ['node', `/work/packages/${program}/src/command.ts`, word],
  );
const keys = {
  roles: () =>
    command('key-store', 'roles', 'postgres', [
      'RCM_KEYS_DATABASE_SUPERUSER_URL',
      'postgres',
      'postgres',
    ]),
  migrate: () =>
    command('key-store', 'migrate', 'rcm_keys_release', [
      'RCM_KEYS_DATABASE_MIGRATION_URL',
      'rcm_keys_migration',
      'rcm_keys',
    ]),
  check: () =>
    command('key-store', 'check', 'postgres', [
      'RCM_KEYS_DATABASE_SUPERUSER_URL',
      'postgres',
      'rcm_keys',
    ]),
};

/** The settings of a client at the door: which role, with which certificate, on which database. */
const at = (role: string, pair: Pair, name: string, door = pooler): ClientConfig => ({
  host: 'localhost',
  port: portOf(door, 6432),
  user: role,
  database: name,
  // The driver hides the key in the object it is given, so it gets one of its own.
  ssl: { ...pair },
  connectionTimeoutMillis: 15_000,
});
async function connected<T>(
  config: ClientConfig,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client(config);
  client.on('error', () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}
const ask = async (client: Client, text: string): Promise<Record<string, unknown>[]> => {
  // The driver takes this setting; its published types do not name it yet.
  const statement: QueryConfig & { queryMode: 'extended' } = { text, queryMode: 'extended' };
  return (await client.query<Record<string, unknown>>(statement)).rows;
};
/** Which role and which database the caller is in, or how it was refused. */
const entry = (config: ClientConfig): Promise<string> =>
  connected(config, async (client) => {
    const text = "SELECT session_user || ' in ' || current_database() AS who";
    const [row] = await ask(client, text);
    return String(row?.who);
  }).catch((error: unknown) => `refused: ${(error as Error).message}`);

const version1 = createSecretKey(randomBytes(32));
const rootKeys: Root = {
  keys: (version) => (version === 1 ? version1 : undefined),
  newest: 1,
};
/** The store, at the door of the pooler, with an address as a program is given one. */
async function withStore<T>(work: (store: KeyStore) => Promise<T>, connections = 5): Promise<T> {
  const folder = makeFolder();
  const files = {
    sslrootcert: pairs[service].ca,
    sslcert: pairs[service].cert,
    sslkey: pairs[service].key,
  };
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(folder, name), text, { mode: 0o600 });
  }
  const connectionString =
    `postgres://${service}@localhost:${String(portOf(pooler, 6432))}/rcm_keys?sslmode=verify-full` +
    Object.keys(files)
      .map((name) => `&${name}=${encodeURIComponent(join(folder, name))}`)
      .join('');
  const pool = openKeyDatabase({ connectionString, connections });
  try {
    return await work(keyStore({ database: pool, root: rootKeys }));
  } finally {
    await pool.end();
  }
}
const startedAt = (container: string): string =>
  run(['inspect', '--format={{.State.StartedAt}}', container]).trim();

before(async () => {
  image = buildImage('database', buildContext('database'));
  run(['pull', '--quiet', nodeImage]);
  network = makeNetwork();
  volumes = {
    data: makeVolume('data'),
    socket: makeVolume('socket'),
    certificates: makeVolume('certificates'),
    foreign: makeVolume('foreign'),
  };
  certificatesIn(volumes.certificates);
  certificatesIn(volumes.foreign);
  pairs = Object.fromEntries(
    Object.keys(numbers).map((role) => [role, pairIn(volumes.certificates, role as Role)]),
  ) as Record<Role, Pair>;
  foreign = pairIn(volumes.foreign, service);
  database = start(
    'database',
    databaseOptions(network, volumes.data, volumes.socket),
    image,
    'rcm-database',
  );
  pooler = start(
    'pooler',
    poolerOptions(network, volumes.certificates, volumes.socket),
    image,
    'rcm-pooler',
  );
  await until('both are healthy', 60, () => isHealthy(database) && isHealthy(pooler));

  const ofProduct = ['RCM_DATABASE_SUPERUSER_URL', 'postgres', 'rcm'] as [string, string, string];
  assert.equal(command('schema', 'roles', 'postgres', ofProduct).status, 0);
  early = {
    answer: await entry(at(service, pairs[service], 'rcm_keys')),
    isHealthy: attempted(['exec', pooler, 'rcm-health']).status === 0,
    application: await entry(at('rcm_application', pairs.rcm_application, 'rcm')),
    startedAt: startedAt(pooler),
  };

  const done = (stdout: string): Ended => ({ status: 0, stdout, stderr: '' });
  assert.deepEqual(keys.roles(), done('roles: applied\n'));
  assert.deepEqual(keys.migrate(), done('migrate: applied 20261227030000_key_store.sql\n'));
  assert.deepEqual(keys.check(), done('check: no difference\n'));
});
after(removeAll);

test('key door: a caller is refused before there is a database, and gets in after it without a restart [LD-181]', async () => {
  assert.match(early.answer, /^refused: .*does not exist/);
  assert.equal(early.isHealthy, true, 'the pooler goes on');
  assert.equal(early.application, 'rcm_application in rcm', 'and serves the product');

  let answer = '';
  await until('the service is in', 10, async () => {
    answer = await entry(at(service, pairs[service], 'rcm_keys'));
    return !answer.startsWith('refused');
  });
  assert.equal(answer, 'rcm_key_service in rcm_keys');
  assert.equal(startedAt(pooler), early.startedAt);
});

test('key door: the store does all that it can through the pooler, and no log holds a word of it [LD-181, NFR-SEC-03]', async () => {
  const named = { firm: firmA, objectToken: token('e1') };
  const called = new Set<string>();
  const wrapped = await withStore(async (whole) => {
    const store = new Proxy(whole, {
      get: (target, name: keyof KeyStore) => {
        called.add(name);
        return target[name];
      },
    });
    assert.deepEqual(await store.createPlatform(), { ok: true });
    assert.deepEqual(await store.createFirm(firmA), { ok: true });
    assert.deepEqual(await store.createPractice(firmA, a1), { ok: true });
    const made = await store.newObjectKey(named);
    assert.ok(made.ok);
    const { reference, key } = made;
    const opened = await store.openObjectKey({ ...named, reference });
    assert.ok(opened.ok);
    assert.deepEqual(Buffer.from(opened.key), Buffer.from(key));

    const moved = { ...named, practice: a1, reference };
    assert.deepEqual(await store.moveObjectKeyToPractice(moved), { ok: true });
    const again = await store.openObjectKey(moved);
    assert.ok(again.ok);
    assert.deepEqual(Buffer.from(again.key), Buffer.from(key));
    // What is stored, before the last of it goes.
    const stored = sql(
      `SELECT encode(wrapped, 'hex') FROM keys.wrapping_key
       UNION ALL SELECT encode(wrapped, 'hex') FROM keys.leaf_key
       UNION ALL SELECT encode(wrapped_key, 'hex') FROM keys.object_key`,
      'rcm_keys',
    ).split('\n');
    assert.deepEqual(await store.destroyObjectKey(moved), { ok: true });
    assert.deepEqual(await store.openObjectKey(moved), {
      ok: false,
      reason: 'not_found',
      cause: 'absent',
    });

    const leaves = await store.leafKeys(firmA);
    assert.ok(leaves.ok);
    assert.deepEqual([leaves.data.newest, leaves.hash.newest], [1, 1]);
    const ofPlatform = await store.platformHashKeys();
    assert.ok(ofPlatform.ok);
    assert.equal(ofPlatform.hash.newest, 1);

    // One that the database refuses: its message could quote the row.
    assert.deepEqual(await store.createFirm(firmA), { ok: false, reason: 'exists' });
    assert.deepEqual([...called].sort(), Object.keys(whole).sort(), 'every function of the store');
    return [...stored, Buffer.from(key).toString('hex'), reference];
  });
  assert.equal(called.size, 9);
  // The platform's, the firm's and the practice's; three leaves; the object's; and two more.
  assert.equal(wrapped.length, 9);

  await until('the pooler logs the end of the caller', 20, () =>
    /rcm_keys\/rcm_key_service@\S+ closing because: client close request/.test(logOf(pooler)),
  );
  const secret = wrapped.flatMap((hex) => [
    hex,
    ...(/^[0-9a-f]+$/.test(hex) ? [Buffer.from(hex, 'hex').toString('base64').slice(0, 40)] : []),
  ]);
  for (const [name, log] of [
    ['database', logOf(database)],
    ['pooler', logOf(pooler)],
  ] as const) {
    assert.match(log, /rcm_key_service/, `the control: the log of the ${name} is read`);
    for (const word of [...secret, named.objectToken, firmA, a1]) {
      assert.ok(!log.includes(word), `the log of the ${name} holds a value`);
    }
    assert.doesNotMatch(log, /SELECT|INSERT|UPDATE|wrapping_key|object_key/, name);
  }
});

test('key door: a certificate opens its own database, and the pooler says why another is refused [LD-181]', async () => {
  const turnedAway = async (what: string, config: ClientConfig, logged: RegExp): Promise<void> => {
    const earlier = logOf(pooler).length;
    assert.match(await entry(config), /^refused: /, what);
    // Its log reaches the container's a moment after its answer.
    await until(`${what}: the pooler logs ${String(logged)}`, 20, () =>
      logged.test(logOf(pooler).slice(earlier)),
    );
    for (const pair of [...Object.values(pairs), foreign]) {
      assert.ok(!logOf(pooler).includes(pair.key.split('\n')[1] ?? ''), what);
    }
  };
  const holders: [Role, string][] = [
    ['rcm_application', 'rcm'],
    ['rcm_emergency', 'rcm'],
    ['rcm_queue', 'rcm'],
    ['rcm_job_interactive', 'rcm'],
    ['rcm_job_normal', 'rcm'],
    ['rcm_job_bulk', 'rcm'],
    [service, 'rcm_keys'],
  ];
  // It is there, so that a rule which took a part of the name would let a caller into it.
  sql('CREATE DATABASE rcm_key');
  try {
    for (const [role, own] of holders) {
      assert.equal(await entry(at(role, pairs[role], own)), `${role} in ${own}`);
      // Its name is shorter or longer than theirs by a part, and that part counts.
      for (const other of ['rcm', 'rcm_keys', 'rcm_key'].filter((name) => name !== own)) {
        await turnedAway(
          `${role} in ${other}`,
          at(role, pairs[role], other),
          new RegExp(`login attempt: db=${other} user=${role} [^]*closing because: login rejected`),
        );
      }
    }
  } finally {
    sql('DROP DATABASE rcm_key');
  }
  // The certificate of one with the name of another, in the database of either.
  for (const name of ['rcm', 'rcm_keys']) {
    for (const [holder, role] of [
      ['rcm_application', service],
      [service, 'rcm_application'],
    ] as const) {
      assert.match(await entry(at(role, pairs[holder], name)), /^refused: /, `${holder} ${name}`);
    }
    for (const role of ['rcm_keys_migration', 'rcm_owner_keys', 'postgres']) {
      assert.match(await entry(at(role, pairs[service], name)), /^refused: /, `${role} ${name}`);
    }
  }
  // The right name, from an authority that is not ours.
  await turnedAway(
    'another authority',
    at(service, { ...foreign, ca: pairs[service].ca }, 'rcm_keys'),
    /certificate verify failed/,
  );
  // And what a caller asks for beside its database does not lead it there.
  for (const options of ['-c dbname=rcm_keys', '-c role=rcm_key_service']) {
    const config = at('rcm_application', pairs.rcm_application, 'rcm');
    assert.match(await entry({ ...config, options }), /^refused: /, options);
    const asked = at('rcm_application', pairs.rcm_application, 'rcm_keys');
    assert.match(await entry({ ...asked, options }), /^refused: /, options);
  }
});

test('key door: on the socket each user is its own logins in their own database, and nobody else [LD-181]', () => {
  const roles = [...logins, ...keyLogins].map(({ name }) => name).concat('postgres');
  const mayBe: Record<string, Record<string, string[]>> = {
    pgbouncer: {
      rcm: [
        'rcm_application',
        'rcm_resolve',
        'rcm_emergency',
        'rcm_queue',
        'rcm_job_interactive',
        'rcm_job_normal',
        'rcm_job_bulk',
      ],
      rcm_keys: [service],
    },
    rcm_release: { rcm: ['rcm_migration'] },
    rcm_keys_release: { rcm_keys: ['rcm_keys_migration'] },
    postgres: { rcm: ['postgres'], rcm_keys: ['postgres'], postgres: ['postgres'] },
    root: {},
    // The one that holds the certificate of the service knocks at the pooler and not here.
    [`${String(numbers[service])}:1100`]: {},
  };
  assert.deepEqual(
    ['1101', '1102', '1104', '999'],
    ['pgbouncer', 'rcm_release', 'rcm_keys_release', 'postgres'].map((user) =>
      run(['exec', pooler, 'id', '-u', user]).trim(),
    ),
  );
  for (const [user, allowed] of Object.entries(mayBe)) {
    for (const name of ['rcm', 'rcm_keys', 'postgres']) {
      for (const role of roles) {
        const what = `${user} as ${role} in ${name}`;
        const { status, stdout, stderr } = psql(pooler, user, role, name, 'SELECT session_user');
        if (allowed[name]?.includes(role)) {
          assert.deepEqual([status, stdout], [0, `${role}\n`], `${what}: ${stderr}`);
        } else {
          assert.deepEqual([status, stdout], [2, ''], what);
          // PostgreSQL itself refuses it, by its files, and not for want of a role or a right.
          assert.match(stderr, /pg_hba\.conf rejects connection|Peer authentication failed/, what);
        }
      }
    }
  }
  // Behind the files the rights say the same.
  assert.equal(
    sql(`SELECT string_agg(rolname || ' ' || datname, ', ' ORDER BY rolname, datname)
           FROM pg_roles, pg_database
          WHERE rolname IN ('rcm_application', 'rcm_emergency', 'rcm_migration', 'rcm_queue',
                            'rcm_job_interactive', 'rcm_job_normal', 'rcm_job_bulk',
                            'rcm_resolve', 'rcm_key_service', 'rcm_keys_migration')
            AND datname LIKE 'rcm%' AND has_database_privilege(rolname, datname, 'CONNECT')`),
    'rcm_application rcm, rcm_emergency rcm, rcm_job_bulk rcm, rcm_job_interactive rcm, ' +
      'rcm_job_normal rcm, rcm_key_service rcm_keys, rcm_keys_migration rcm_keys, ' +
      'rcm_migration rcm, rcm_queue rcm, rcm_resolve rcm',
  );
});

/** How many connections of a role are at work in a database. */
const atWork = (role: string, name: string): number =>
  Number(
    sql(`SELECT count(*) FROM pg_stat_activity WHERE usename = '${role}'
          AND datname = '${name}' AND state = 'active' AND query LIKE '%pg_sleep%'`),
  );
/** How many connections of its pooled roles a database holds, at work or not. */
const heldIn = (name: string): number =>
  Number(
    sql(`SELECT count(*) FROM pg_stat_activity WHERE datname = '${name}'
          AND usename IN ('rcm_application', 'rcm_resolve', 'rcm_emergency', 'rcm_queue',
                          'rcm_job_interactive', 'rcm_job_normal', 'rcm_job_bulk', 'rcm_key_service')`),
  );
/** As many callers as this, each with one statement that lasts so long; and how each ended. */
const crowd = (role: Role, name: string, count: number, seconds: number, door = pooler) =>
  Promise.all(
    Array.from({ length: count }, () =>
      connected(at(role, pairs[role], name, door), (client) =>
        ask(client, `SELECT pg_sleep(${String(seconds)})`),
      ).then(
        () => 'answered',
        (error: unknown) => (error as Error).message,
      ),
    ),
  );
const tally = (answers: string[]): Record<string, number> =>
  Object.fromEntries(
    [...new Set(answers)].map((answer) => [answer, answers.filter((one) => one === answer).length]),
  );

test('key door: the pooler holds the limit of each database, and not only that of a role [LD-181]', async () => {
  // The limit of a database is the sum of its roles, so theirs is met first. Here it is not.
  const file = join(makeFolder(), 'pgbouncer.ini');
  const written = readFileSync(join(root, 'deploy/database/pgbouncer.ini'), 'utf8');
  const narrow = written.replace(/^(rcm_keys = .* max_db_connections=)20$/m, '$13');
  assert.notEqual(narrow, written);
  writeFileSync(file, narrow, { mode: 0o644 });
  const door = start(
    'narrow',
    [
      ...poolerOptions(network, volumes.certificates, volumes.socket),
      `--volume=${file}:/etc/rcm/pgbouncer.ini:ro`,
    ],
    image,
    'rcm-pooler',
  );
  await until('the narrow pooler is healthy', 60, () => isHealthy(door));
  const callers = crowd(service, 'rcm_keys', 6, 3, door);
  await until('three are at work', 20, () => atWork(service, 'rcm_keys') === 3);
  await pause(1000);
  assert.equal(atWork(service, 'rcm_keys'), 3);
  assert.equal(
    await entry(at('rcm_application', pairs.rcm_application, 'rcm', door)),
    'rcm_application in rcm',
  );
  assert.deepEqual(tally(await callers), { answered: 3, query_wait_timeout: 3 });
  run(['rm', '--force', door]);
});

test('key door: a crowd at one database takes no place of the other, and neither goes above its limit [LD-181]', async () => {
  // More callers than places: those above them wait, and are told so when their time is over.
  const application = crowd('rcm_application', 'rcm', 80, 4);
  await until('the application has every place', 20, () => atWork('rcm_application', 'rcm') === 60);
  await withStore(async (store) => {
    assert.ok((await store.platformHashKeys()).ok, 'the store works beside it');
  });
  assert.equal(await entry(at(service, pairs[service], 'rcm_keys')), 'rcm_key_service in rcm_keys');
  assert.equal(atWork('rcm_application', 'rcm'), 60, 'the crowd was there all the time');
  assert.ok(heldIn('rcm') <= 84, String(heldIn('rcm')));
  assert.deepEqual(tally(await application), { answered: 60, query_wait_timeout: 20 });

  const keysCrowd = crowd(service, 'rcm_keys', 40, 4);
  await until('the service has every place', 20, () => atWork(service, 'rcm_keys') === 20);
  const others = Array.from({ length: 10 }, () =>
    entry(at('rcm_application', pairs.rcm_application, 'rcm')),
  );
  assert.deepEqual(tally(await Promise.all(others)), { 'rcm_application in rcm': 10 });
  assert.equal(atWork(service, 'rcm_keys'), 20, 'the crowd was there all the time');
  assert.equal(heldIn('rcm_keys'), 20);
  assert.deepEqual(tally(await keysCrowd), { answered: 20, query_wait_timeout: 20 });
});

test('key door: the server has a place for every login of both databases and the superuser [LD-181]', async () => {
  const callers = [
    crowd('rcm_application', 'rcm', 60, 5),
    crowd('rcm_resolve', 'rcm', 5, 5),
    crowd('rcm_emergency', 'rcm', 2, 5),
    crowd('rcm_queue', 'rcm', 3, 5),
    crowd('rcm_job_interactive', 'rcm', 6, 5),
    crowd('rcm_job_normal', 'rcm', 4, 5),
    crowd('rcm_job_bulk', 'rcm', 4, 5),
    crowd(service, 'rcm_keys', 20, 4),
  ];
  for (const [user, role, name] of [
    ['rcm_release', 'rcm_migration', 'rcm'],
    ['rcm_keys_release', 'rcm_keys_migration', 'rcm_keys'],
  ] as const) {
    for (let count = 0; count < 2; count += 1) {
      run(
        ['exec', '--detach', `--user=${user}`, pooler, 'psql', `--host=${inside.socket}`].concat([
          ...[`--username=${role}`, `--dbname=${name}`, '--command=SELECT pg_sleep(6)'],
        ]),
      );
    }
  }
  const everybody = `SELECT count(*) FROM pg_stat_activity
    WHERE state = 'active' AND query LIKE 'SELECT pg_sleep(%'`;
  await until('all 108 are at work', 20, () => sql(everybody) === '108');
  assert.deepEqual(tally((await Promise.all(callers)).flat()), { answered: 104 });
});

test('key door: after a restart of the server both databases are there, and the store works again [LD-181]', async () => {
  const began = startedAt(pooler);
  await withStore(async (store) => {
    assert.ok((await store.platformHashKeys()).ok);
    run(['stop', database]);
    const { ok, ...lost } = await store.platformHashKeys();
    assert.deepEqual([ok, (lost as { reason?: string }).reason], [false, 'unavailable']);
    run(['start', database]);
    await until('the database is healthy again', 60, () => isHealthy(database));
    // The same store, with the same pool, finds its way back.
    await until('the store works again', 20, async () => (await store.platformHashKeys()).ok);
  });
  const application = at('rcm_application', pairs.rcm_application, 'rcm');
  assert.equal(await entry(application), 'rcm_application in rcm');
  assert.equal(startedAt(pooler), began, 'the pooler was not touched');
  assert.deepEqual(keys.check(), { status: 0, stdout: 'check: no difference\n', stderr: '' });
});
