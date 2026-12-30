import assert from 'node:assert/strict';
import { createHash, createPrivateKey, randomBytes, sign, X509Certificate } from 'node:crypto';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import {
  containers,
  databaseOptions as optionsOfDatabase,
  inside,
  nodeImage,
  pins,
  poolerOptions as optionsOfPooler,
  until,
  type Ended,
} from '@rcm/test-db';
import { Client, Pool, type ClientConfig, type DatabaseError, type QueryConfig } from 'pg';
import { logins, neighbours, owners } from './roles.ts';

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
  removeAll,
  run,
  start,
  ...published
} = containers('rcm-dep');
const root = resolve(import.meta.dirname, '../../..');

/** A certificate and its key, and the authority the holder believes. */
interface Pair {
  ca: string;
  cert: string;
  key: string;
}

/** The numbers that the programs of the pooled roles run as: the server holds the first two. */
const numbers = {
  rcm_application: 2001,
  rcm_resolve: 2001,
  rcm_emergency: 2002,
  rcm_queue: 2004,
  rcm_job_interactive: 2005,
  rcm_job_normal: 2006,
  rcm_job_bulk: 2007,
  rcm_key_service: 2003,
};
const makes = [
  'rcm-certificates',
  '/certificates',
  '--pooler-names',
  'rcm-pooler,localhost',
  ...Object.entries(numbers).flatMap(([role, number]) => ['--owner', `${role}=${String(number)}`]),
  '--together',
  'rcm_application,rcm_resolve',
];

let context: string;
let image: string;
let network: string;
let volumes: { data: string; socket: string; certificates: string; invented: string };
let database: string;
let pooler: string;
/** A pooler like the first, that believes an authority whose key this test has. */
let second: string;
/** A pooler with nobody on its socket: it gives up while the other tests run. */
let alone: string;
/** Holds both volumes of certificates, as root. */
let keeper: string;
let application: Pair;
let emergency: Pair;

const inKeeper = (command: string[], input?: string): Ended =>
  attempted(['exec', '--interactive', keeper, ...command], input);
const read = (path: string): string => run(['exec', keeper, 'cat', path]);
const pairIn = (folder: string): Pair => ({
  ca: read(`${folder}/authority.crt`),
  cert: read(`${folder}/client.crt`),
  key: read(`${folder}/client.key`),
});
const sqlIn = (container: string, text: string): string =>
  run(
    ['exec', '--interactive', container, 'psql', `--host=${inside.socket}`, '--dbname=rcm']
      .concat(['--no-psqlrc', '--quiet', '--tuples-only', '--no-align'])
      .concat(['--set=ON_ERROR_STOP=1']),
    text,
  ).trim();
const sql = (text: string): string => sqlIn(database, text);

const poolerOptions = (certificates: string, socket: string): string[] =>
  optionsOfPooler(network, certificates, socket);
const databaseOptions = (data: string, socket: string): string[] =>
  optionsOfDatabase(network, data, socket);
const portOf = (container: string): number => published.portOf(container, 6432);

/** The settings of a client at a door: which role, with which certificate, on which database. */
const at = (door: string, user: string, ssl: ClientConfig['ssl'], name = 'rcm'): ClientConfig => ({
  host: 'localhost',
  port: portOf(door),
  user,
  database: name,
  // The driver hides the key in the object it is given, so it gets one of its own.
  ssl: typeof ssl === 'object' ? { ...ssl } : ssl,
});

/** The driver takes this setting; its published types do not name it yet. */
interface Extended extends QueryConfig {
  queryMode: 'extended';
}
const ask = async (
  client: Pick<Client, 'query'>,
  text: string,
  values: unknown[] = [],
): Promise<Record<string, unknown>[]> => {
  const statement: Extended = { text, values, queryMode: 'extended' };
  return (await client.query<Record<string, unknown>>(statement)).rows;
};
const outcome = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'answered',
    (error: unknown) => (error as DatabaseError).code ?? (error as Error).message,
  );
async function connected<T>(
  config: ClientConfig,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionTimeoutMillis: 10_000, ...config });
  client.on('error', () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}
/** Who the caller is once it is in, or how it was refused. */
const entry = (config: ClientConfig): Promise<string> =>
  connected(config, async (client) => {
    const [row] = await ask(client, 'SELECT session_user || $1 AS who', [' is in']);
    return String(row?.who);
  }).catch((error: unknown) => `refused: ${(error as Error).message}`);

/**
 * The database command comes on the socket, as the user the map names, with these addresses:
 * the socket stands behind `host`, where the driver takes it over the name before it.
 */
const command = (
  user: 'postgres' | 'rcm_release',
  word: string,
  variable: string,
  role: string,
): Ended =>
  once(
    [
      `--user=${String(pins.users[user])}:${String(pins.groups.rcm_socket)}`,
      '--network=none',
      `--volume=${volumes.socket}:${inside.socket}`,
      `--volume=${root}:/work:ro`,
      `--env=${variable}=postgres://${role}@localhost/rcm?host=${inside.socket}`,
    ],
    nodeImage,
    ['node', '/work/packages/schema/src/command.ts', word],
  );
const superuser = ['RCM_DATABASE_SUPERUSER_URL', 'postgres'] as const;
const migration = ['RCM_DATABASE_MIGRATION_URL', 'rcm_migration'] as const;

const firm = '0193a000-0000-7000-8000-00000000000a';
const account = '0193a000-0000-7000-8000-0000000000c1';
const token = createHash('sha256').update('an invented session').digest('base64url');
const hash = createHash('sha256').update(token).digest('hex');

/**
 * An authority whose key stays with this test, so that it can issue what ours never would.
 * It has the name of ours: a name is not what makes an authority.
 */
const inventedAuthority = `
set -eu
cd /invented
new_key() { openssl genpkey -quiet -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1"; }
new_key authority.key
openssl req -x509 -config /dev/null -key authority.key -days 5 -subj '/CN=rcm stage 1 pooler door' \\
  -addext basicConstraints=critical,CA:TRUE -out authority.crt
make() { # folder, file, subject, use, first day, last day, more
  mkdir "$1"; new_key "$1/$2.key"; cp authority.crt "$1/"
  openssl req -new -config /dev/null -utf8 -key "$1/$2.key" -subj "$3" -out request
  printf 'extendedKeyUsage=%s\\n%b' "$4" "$7" > ext
  openssl x509 -req -in request -CA authority.crt -CAkey authority.key -extfile ext \\
    -not_before "$5" -not_after "$6" -out "$1/$2.crt" 2>/dev/null
}
day() { date -u -d "$1" +%Y%m%d%H%M%SZ; }
now=$(day now); later=$(day '+4 days')
make pooler server /CN=pooler serverAuth "$now" "$later" 'subjectAltName=DNS:localhost\\n'
make right client /CN=rcm_application clientAuth "$now" "$later" ''
make ended client /CN=rcm_application clientAuth "$(day '-4 days')" "$(day '-1 day')" ''
make early client /CN=rcm_application clientAuth "$later" "$(day '+5 days')" ''
make purpose client /CN=rcm_application serverAuth "$now" "$later" ''
make space client '/CN=rcm_application ' clientAuth "$now" "$later" ''
make longer client /CN=rcm_application#x clientAuth "$now" "$later" ''
make capitals client /CN=RCM_APPLICATION clientAuth "$now" "$later" ''
make nameless client /O=rcm_application clientAuth "$now" "$later" ''
mkdir self; new_key self/client.key; cp authority.crt self/
openssl req -x509 -config /dev/null -key self/client.key -days 5 -subj /CN=rcm_application \\
  -out self/client.crt
chown -R pgbouncer pooler
`;

before(async () => {
  context = buildContext('database');
  image = buildImage('database', context);
  run(['pull', '--quiet', nodeImage]);
  network = makeNetwork();
  volumes = {
    data: makeVolume('data'),
    socket: makeVolume('socket'),
    certificates: makeVolume('certificates'),
    invented: makeVolume('invented'),
  };
  keeper = start(
    'keeper',
    [
      '--user=root',
      '--network=none',
      '--no-healthcheck',
      `--volume=${volumes.certificates}:/certificates`,
      `--volume=${volumes.invented}:/invented`,
    ],
    image,
    'sleep',
    '900',
  );
  assert.deepEqual(inKeeper(makes), {
    status: 0,
    stdout:
      'made in /certificates, for 90 days: authority.crt pooler rcm_application rcm_resolve rcm_emergency rcm_queue rcm_job_interactive rcm_job_normal rcm_job_bulk rcm_key_service\n',
    stderr: '',
  });
  const invented = inKeeper(['sh'], inventedAuthority);
  assert.equal(invented.status, 0, invented.stderr);
  application = pairIn('/certificates/rcm_application');
  emergency = pairIn('/certificates/rcm_emergency');

  alone = start(
    'alone',
    poolerOptions(volumes.certificates, makeVolume('nobody')),
    image,
    'rcm-pooler',
  );
  // Before the database, on purpose: it waits for it.
  pooler = start(
    'pooler',
    poolerOptions(volumes.certificates, volumes.socket),
    image,
    'rcm-pooler',
  );
  await pause(1500);
  database = start(
    'database',
    [...databaseOptions(volumes.data, volumes.socket), '--network-alias=rcm-database'],
    image,
    'rcm-database',
  );
  second = start('second', poolerOptions(volumes.invented, volumes.socket), image, 'rcm-pooler');
  await until('the database is healthy', 60, () => isHealthy(database));

  assert.deepEqual(command('postgres', 'roles', ...superuser), {
    status: 0,
    stdout: 'roles: applied\n',
    stderr: '',
  });
  const migrated = command('rcm_release', 'migrate', ...migration);
  assert.deepEqual([migrated.status, migrated.stderr], [0, '']);
  const checked = command('postgres', 'check', ...superuser);
  assert.deepEqual([checked.status, checked.stderr], [0, '']);
  // And the user of one is not the other.
  assert.equal(command('rcm_release', 'check', ...superuser).status, 3);
  assert.equal(command('postgres', 'migrate', ...migration).status, 3);
  sql(`INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
         VALUES ('${firm}', 'active', false, 'America/New_York');
       INSERT INTO identity.account (id, firm_id, kind, state)
         VALUES ('${account}', '${firm}', 'firm_user', 'active');
       INSERT INTO identity.session
         (id, firm_id, account_id, identifier_hash, started_at, last_activity_at,
          last_authenticated_at, state)
         VALUES ('0193a000-0000-7000-8000-0000000000e1', '${firm}', '${account}',
          decode('${hash}', 'hex'), clock_timestamp() - interval '3 minutes',
          clock_timestamp() - interval '1 minute', clock_timestamp() - interval '2 minutes',
          'active');`);
  await until('the poolers are healthy', 60, () => isHealthy(pooler) && isHealthy(second));
});
after(removeAll);

test('deployed: a role comes in with its own certificate and with nothing else [ADR-031]', async () => {
  // The pooler stood there before the database and waited for it.
  assert.equal(await entry(at(pooler, 'rcm_application', application)), 'rcm_application is in');
  assert.equal(await entry(at(pooler, 'rcm_emergency', emergency)), 'rcm_emergency is in');

  // The address as the product's programs are given it, and the statements of `inScope`.
  const folder = makeFolder();
  const files = { sslrootcert: application.ca, sslcert: application.cert, sslkey: application.key };
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(folder, name), text, { mode: 0o600 });
  }
  const address =
    `postgres://rcm_application@localhost:${String(portOf(pooler))}/rcm?sslmode=verify-full` +
    Object.keys(files)
      .map((name) => `&${name}=${encodeURIComponent(join(folder, name))}`)
      .join('');
  const pool = new Pool({ connectionString: address, max: 1 });
  try {
    const client = await pool.connect();
    await ask(client, 'BEGIN ISOLATION LEVEL READ COMMITTED');
    const [principal] = await ask(client, 'SELECT * FROM platform.scope_begin($1)', [token]);
    assert.equal(principal?.firm_id, firm);
    assert.deepEqual(await ask(client, 'SELECT id FROM identity.firm'), [{ id: firm }]);
    await ask(client, 'COMMIT');
    assert.deepEqual(await ask(client, 'SELECT id FROM identity.firm'), [], 'the scope went too');
    client.release();
  } finally {
    await pool.end();
  }

  const refused = async (
    what: string,
    config: ClientConfig,
    said: RegExp,
    logged: RegExp,
  ): Promise<void> => {
    const door = config.port === portOf(second) ? second : pooler;
    const earlier = logOf(door).length;
    assert.match(await entry(config), said, what);
    // Its log reaches the container's a moment after its answer.
    await until(`${what}: the pooler logs ${String(logged)}`, 20, () =>
      logged.test(logOf(door).slice(earlier)),
    );
  };
  const believes = { ca: application.ca };
  const cut = /^refused: .*(alert|reset|terminated unexpectedly|disconnected)/;
  await refused(
    'no TLS',
    at(pooler, 'rcm_application', false),
    /^refused: SSL required/,
    /SSL req/,
  );
  await refused(
    'TLS 1.2',
    at(pooler, 'rcm_application', { ...application, maxVersion: 'TLSv1.2' }),
    cut,
    /unsupported protocol/,
  );
  await refused(
    'no certificate',
    at(pooler, 'rcm_application', believes),
    cut,
    /peer did not return a certificate/,
  );
  // The same door for an authority of the test. First the control: what is right gets in.
  const right = pairIn('/invented/right');
  assert.equal(await entry(at(second, 'rcm_application', right)), 'rcm_application is in');
  const failed = /certificate verify failed/;
  await refused(
    'another authority',
    at(pooler, 'rcm_application', { ...right, ...believes }),
    cut,
    failed,
  );
  await refused(
    'our authority at the other door',
    at(second, 'rcm_application', { ...application, ca: right.ca }),
    cut,
    failed,
  );
  for (const what of ['ended', 'early', 'self', 'purpose']) {
    await refused(what, at(second, 'rcm_application', pairIn(`/invented/${what}`)), cut, failed);
  }
  const misnamed = /certificate name mismatch/;
  const turnedAway = /^refused: certificate authentication failed/;
  for (const what of ['space', 'longer', 'nameless']) {
    const pair = pairIn(`/invented/${what}`);
    await refused(what, at(second, 'rcm_application', pair), turnedAway, misnamed);
  }
  const zeroed = withZeroByte(pairIn('/invented/longer'), read('/invented/authority.key'));
  await refused(
    'a zero byte after the role',
    at(second, 'rcm_application', zeroed),
    turnedAway,
    misnamed,
  );
  // PgBouncer does not tell capitals apart: such a certificate opens the role it spells, and
  // no other. Only the authority could make one, and it takes its names from the roles.
  const capitals = pairIn('/invented/capitals');
  assert.equal(await entry(at(second, 'rcm_application', capitals)), 'rcm_application is in');
  await refused('capitals', at(second, 'rcm_emergency', capitals), turnedAway, misnamed);
  // And a client does not take another door for this one.
  assert.match(
    await entry(at(pooler, 'rcm_application', { ...application, ca: right.ca })),
    /^refused: .*(unable to|self-signed|signature)/,
  );

  // Without its certificates a pooler does not start at all.
  const socket = `--volume=${volumes.socket}:${inside.socket}`;
  assert.deepEqual(once(['--user=pgbouncer', socket], image, ['rcm-pooler']), {
    status: 1,
    stdout: '',
    stderr: 'rcm-pooler: /run/rcm/certificates/pooler/server.key is not there, or not readable\n',
  });
  assert.equal(
    once(['--user=root', socket], image, ['rcm-pooler']).stderr,
    'rcm-pooler: runs as the user pgbouncer\n',
  );
});

/** `rcm_application#x` with a zero byte for the `#`, signed again by the authority. */
function withZeroByte(pair: Pair, authorityKey: string): Pair {
  const der = Buffer.from(new X509Certificate(pair.cert).raw);
  // Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm, signature BIT STRING }
  const sizeAt = (offset: number): { header: number; whole: number } => {
    const first = der[offset + 1] ?? 0;
    const bytes = first < 0x80 ? 0 : first & 0x7f;
    const content = bytes === 0 ? first : der.readUIntBE(offset + 2, bytes);
    return { header: 2 + bytes, whole: 2 + bytes + content };
  };
  const start = sizeAt(0).header;
  const end = start + sizeAt(start).whole;
  const body = Buffer.from(der.subarray(start, end));
  const place = body.lastIndexOf('rcm_application#x');
  assert.ok(place > 0);
  body[place + 'rcm_application'.length] = 0;
  const signature = sign('sha256', body, authorityKey);
  const signed = Buffer.concat([
    body,
    der.subarray(end, end + sizeAt(end).whole),
    Buffer.from([0x03, signature.length + 1, 0x00]),
    signature,
  ]);
  const whole = Buffer.concat([
    Buffer.from([0x30, 0x82, signed.length >> 8, signed.length & 0xff]),
    signed,
  ]);
  return { ...pair, cert: new X509Certificate(whole).toString() };
}

test('deployed: a certificate opens the role it names and no other [ADR-031]', async () => {
  const names = [
    ...logins.map(({ name }) => name),
    ...owners.map(({ name }) => name),
    ...neighbours,
    'postgres',
    'pgbouncer',
    'rcm_release',
    'RCM_APPLICATION',
    'nobody_we_know',
  ];
  assert.ok(names.includes('rcm_migration') && names.includes('rcm_owner_tables'));
  const held = {
    rcm_application: application,
    rcm_emergency: emergency,
    ...Object.fromEntries(
      ['rcm_resolve', 'rcm_queue', 'rcm_job_interactive', 'rcm_job_normal', 'rcm_job_bulk'].map(
        (name) => [name, pairIn(`/certificates/${name}`)],
      ),
    ),
  };
  for (const [holder, pair] of Object.entries(held)) {
    for (const name of names) {
      const found = await entry(at(pooler, name, pair));
      if (name === holder) assert.equal(found, `${name} is in`);
      // Whatever the reason, the caller hears of a failed login and of nothing else.
      else assert.match(found, /^refused: .*(authentication|login)/, `${holder} as ${name}`);
    }
    // One database. Neither another of the server nor the pooler's own console.
    for (const name of ['pgbouncer', 'postgres', 'template1', 'nowhere']) {
      assert.match(await entry(at(pooler, holder, pair, name)), /^refused: /, name);
    }
    assert.match(await entry(at(pooler, 'pgbouncer', pair, 'pgbouncer')), /^refused: /);
  }
  // The key of one with the certificate of the other.
  assert.match(
    await entry(at(pooler, 'rcm_emergency', { ...application, cert: emergency.cert })),
    /^refused: .*key values mismatch/,
  );
});

test('deployed: a crowd at the door shuts nobody out and is not remembered [ADR-031]', async () => {
  const setup = at(pooler, 'rcm_application', application);
  /** What the pooler's process holds in memory, in kB. */
  const held = (): number =>
    Number(
      /^VmRSS:\s+(\d+) kB$/m.exec(
        run(['exec', pooler, 'sh', '-c', 'cat /proc/$(pidof pgbouncer)/status']),
      )?.[1],
    );
  /** Logins to databases that nobody has, some at a time, each under a name of its own. */
  const madeUp = async (count: number, sign: string): Promise<void> => {
    for (let done = 0; done < count; done += 50) {
      const found = await Promise.all(
        Array.from({ length: 50 }, (_, index) =>
          entry({ ...setup, database: `${sign}_${String(done + index)}` }),
        ),
      );
      for (const one of found) assert.match(one, /^refused: /);
    }
  };
  // The first ones make the pooler take the memory it then uses again.
  await madeUp(500, 'first');
  const before = held();
  await madeUp(2000, 'then');
  const grown = held() - before;
  assert.ok(grown < 2000, `it remembers the names: ${String(grown)} kB more`);
  assert.equal(await entry(setup), 'rcm_application is in');

  // Callers that connect and say nothing: room is kept beside them, and they are sent away.
  const port = portOf(pooler);
  for (const [count, within] of [
    [300, 2000],
    [600, 10_000],
  ] as const) {
    const silent = Array.from({ length: count }, () => connect(port, '127.0.0.1'));
    try {
      await Promise.all(
        silent.map(
          (socket) =>
            new Promise<void>((resolved, failed) => {
              socket.once('connect', resolved).once('error', failed);
            }),
        ),
      );
      for (const socket of silent) socket.on('error', () => undefined);
      await pause(500);
      const began = Date.now();
      let answer = await entry(setup);
      while (answer !== 'rcm_application is in' && Date.now() - began < within) {
        await pause(300);
        answer = await entry(setup);
      }
      assert.equal(answer, 'rcm_application is in', `behind ${String(count)}`);
      assert.ok(Date.now() - began < within, `behind ${String(count)}`);
    } finally {
      for (const socket of silent) socket.destroy();
    }
  }
  await until('the pooler logs that it sent the silent ones away', 20, () =>
    logOf(pooler).includes('closing because: client_login_timeout'),
  );
});

test('deployed: the database listens on no address, and its socket lets in only whom the map names [ADR-003]', () => {
  assert.equal(sql('SHOW listen_addresses'), '');
  const answers = (container: string, host: string, port = 5432): boolean =>
    attempted(
      ['exec', container, 'timeout', '5', 'bash', '-c'].concat(
        `: </dev/tcp/${host}/${String(port)}`,
      ),
    ).status === 0;
  assert.ok(answers(database, pooler, 6432), 'the control: a port that does listen');
  assert.equal(answers(database, '127.0.0.1'), false, 'inside its own container');
  assert.equal(answers(database, 'rcm-database'), false, 'by its own name');
  assert.equal(answers(pooler, 'rcm-database'), false, 'from the pooler');
  // In the kernel's list, 0A is a socket that listens and 1538 is 5432.
  const listed = run(['exec', database, 'sh', '-c', 'cat /proc/net/tcp*']);
  assert.doesNotMatch(listed, /:1538 \S+ 0A /);

  // From the container of the pooler, whose users have the same numbers.
  const roles = [...logins, ...owners].map(({ name }) => name).concat(neighbours, 'postgres');
  const mayBe: Record<string, string[]> = {
    pgbouncer: [
      'rcm_application',
      'rcm_resolve',
      'rcm_emergency',
      'rcm_queue',
      'rcm_job_interactive',
      'rcm_job_normal',
      'rcm_job_bulk',
    ],
    rcm_release: ['rcm_migration'],
    // It has a database of its own, and no door into this one.
    rcm_keys_release: [],
    postgres: ['postgres'],
    // Root passes every file mode, and is still nobody here.
    root: [],
    nobody: [],
    '2001:2001': [],
  };
  const psql = (user: string, role: string, name: string): Ended =>
    attempted(
      ['exec', `--user=${user}`, pooler, 'psql', `--host=${inside.socket}`]
        .concat(['--no-psqlrc', '--no-password', '--tuples-only', '--no-align'])
        .concat([`--username=${role}`, `--dbname=${name}`, '--command=SELECT session_user']),
    );
  for (const [user, allowed] of Object.entries(mayBe)) {
    for (const role of roles) {
      const { status, stdout, stderr } = psql(user, role, 'rcm');
      if (allowed.includes(role)) assert.equal(stdout, `${role}\n`, `${user}: ${stderr}`);
      else assert.deepEqual([status, stdout], [2, ''], `${user} as ${role}`);
    }
    // Another database is for the superuser alone.
    const other = psql(user, allowed[0] ?? 'postgres', 'postgres');
    assert.equal(other.status === 0, user === 'postgres', `${user}: ${other.stderr}`);
  }
  for (const user of ['nobody', '2001:2001']) {
    assert.match(psql(user, 'rcm_application', 'rcm').stderr, /Permission denied/, user);
  }
  const modeOf = (path: string): string =>
    run(['exec', database, 'stat', '--format=%a %U %G', path]);
  assert.equal(modeOf(inside.socket), '750 postgres rcm_socket\n');
  assert.equal(modeOf(`${inside.socket}/.s.PGSQL.5432`), '770 postgres rcm_socket\n');
  // What PostgreSQL itself read from the file, and that it read every line.
  assert.equal(
    sql(`SELECT concat_ws(' ', type, database, user_name, auth_method, options, error)
           FROM pg_hba_file_rules ORDER BY rule_number`),
    [
      'local {rcm} {rcm_application} peer {map=pooler}',
      'local {rcm} {rcm_resolve} peer {map=pooler}',
      'local {rcm} {rcm_emergency} peer {map=pooler}',
      'local {rcm} {rcm_queue} peer {map=pooler}',
      'local {rcm} {rcm_job_interactive} peer {map=pooler}',
      'local {rcm} {rcm_job_normal} peer {map=pooler}',
      'local {rcm} {rcm_job_bulk} peer {map=pooler}',
      'local {rcm} {rcm_migration} peer {map=release}',
      'local {rcm_keys} {rcm_key_service} peer {map=pooler}',
      'local {rcm_keys} {rcm_keys_migration} peer {map=keyrelease}',
      'local {all} {postgres} peer',
      'local {all} {all} reject',
      'host {all} {all} reject',
    ].join('\n'),
  );

  // Neither runs as root, and each runs as its own user.
  for (const [container, number] of [
    [database, '999'],
    [pooler, '1101'],
  ] as const) {
    const processes = run(['top', container, '-eo', 'pid,uid,args']).trim().split('\n').slice(1);
    assert.ok(processes.length > 1);
    for (const line of processes) assert.match(line, new RegExp(`^\\s*\\d+\\s+${number}\\s`));
  }
  assert.equal(
    once(['--user=root'], image, ['rcm-database']).stderr,
    'rcm-database: runs as the user postgres\n',
  );
});

test('deployed: nothing has a password and none is asked for [ADR-003]', async () => {
  assert.equal(sql('SELECT count(*) FROM pg_authid WHERE rolpassword IS NOT NULL'), '0');
  assert.equal(
    sql(`SELECT string_agg(DISTINCT auth_method, ' ') FROM pg_hba_file_rules`),
    'peer reject',
  );
  // Even a role that is given one cannot come in with it, by either door.
  const password = randomBytes(12).toString('hex');
  sql(`ALTER ROLE rcm_application PASSWORD '${password}'`);
  try {
    const bySocket = attempted(
      ['exec', '--user=root', `--env=PGPASSWORD=${password}`, database, 'psql'].concat([
        `--host=${inside.socket}`,
        '--username=rcm_application',
        '--dbname=rcm',
        '--command=SELECT 1',
      ]),
    );
    assert.equal(bySocket.status, 2);
    assert.match(bySocket.stderr, /Peer authentication failed/);
    assert.match(
      await entry({ ...at(pooler, 'rcm_application', { ca: application.ca }), password }),
      /^refused: /,
    );
    assert.match(
      await entry({ ...at(pooler, 'rcm_application', emergency), password }),
      /^refused: certificate authentication failed/,
    );
  } finally {
    sql('ALTER ROLE rcm_application PASSWORD NULL');
  }
  // A role may give itself one, and change its own limits: neither opens anything, and the
  // check of the database command tells of both.
  await connected(at(pooler, 'rcm_application', application), async (client) => {
    await ask(client, `ALTER ROLE rcm_application PASSWORD '${password}'`);
    await ask(client, 'ALTER ROLE rcm_application SET statement_timeout = 0');
  });
  assert.equal(sql('SELECT count(*) FROM pg_authid WHERE rolpassword IS NOT NULL'), '1');
  assert.match(
    await entry({ ...at(pooler, 'rcm_application', { ca: application.ca }), password }),
    /^refused: /,
  );
  const told = command('postgres', 'check', ...superuser);
  assert.equal(told.status, 1);
  assert.match(told.stderr, /password/);
  assert.match(told.stderr, /statement_timeout/);
  assert.equal(command('postgres', 'roles', ...superuser).status, 0);
  assert.equal(command('postgres', 'check', ...superuser).status, 0);
  // The files of the image hold names and no secret.
  assert.equal(
    run(['exec', pooler, 'cat', '/etc/rcm/pgbouncer_users.txt']),
    '"rcm_application" ""\n"rcm_resolve" ""\n"rcm_emergency" ""\n"rcm_queue" ""\n' +
      '"rcm_job_interactive" ""\n' +
      '"rcm_job_normal" ""\n"rcm_job_bulk" ""\n"rcm_key_service" ""\n',
  );
  assert.doesNotMatch(
    run(['inspect', '--format={{json .Config.Env}}', database, pooler]),
    /PASSWORD|SECRET|TOKEN/i,
  );
});

test('deployed: the pooler is the one the tests know [ADR-031]', async () => {
  const setup = at(pooler, 'rcm_application', application);
  // The simple protocol, by which one text could hold several statements.
  assert.match(
    await outcome(connected(setup, (client) => client.query('SELECT 1'))),
    /^08P01$|PQexec disallowed/,
  );
  // What one transaction left is gone for the next.
  await connected(setup, async (client) => {
    const left = `SELECT current_setting('statement_timeout') AS statement,
                         current_setting('test.kept', true) AS kept`;
    await ask(client, 'BEGIN');
    await ask(client, `SET statement_timeout = 0`);
    await ask(client, `SET test.kept = 'mine'`);
    assert.deepEqual(await ask(client, left), [{ statement: '0', kept: 'mine' }]);
    await ask(client, 'COMMIT');
    const [after] = await ask(client, left);
    assert.equal(after?.statement, '10s');
    assert.ok(!after.kept);
  });
  const began = Date.now();
  const [statement, idle] = await Promise.all([
    connected(setup, (client) => outcome(ask(client, 'SELECT pg_sleep(30)'))),
    connected(setup, async (client) => {
      await ask(client, 'BEGIN');
      await pause(6000);
      return outcome(ask(client, 'SELECT 1'));
    }),
  ]);
  assert.equal(statement, '57014', 'ended by the limit of the role');
  assert.match(idle, /^25P03$|^08P01$|terminat|timeout|onnection/, 'an idle transaction');
  assert.ok(Date.now() - began < 14_000);
});

test('deployed: the log names no statement and no value [NFR-SEC-03]', async () => {
  const marker = `marker-${randomBytes(6).toString('hex')}`;
  sql(`CREATE TABLE public.kept (note text UNIQUE CHECK (note NOT LIKE 'wrong%'));
       GRANT USAGE ON SCHEMA public TO rcm_application;
       GRANT INSERT ON public.kept TO rcm_application`);
  await connected(at(pooler, 'rcm_application', application), async (client) => {
    const insert = 'INSERT INTO public.kept VALUES ($1)';
    const told: [string, Promise<unknown>][] = [];
    const tries = async (code: string, text: string, values?: unknown[]): Promise<void> => {
      const work = ask(client, text, values);
      told.push([code, work]);
      assert.equal(await outcome(work), code, text);
    };
    await tries('22P02', `SELECT '${marker}'::integer`);
    await tries('22P02', 'SELECT $1::text::integer', [marker]);
    await tries('42703', `SELECT "${marker}"`);
    await tries('answered', insert, [marker]);
    await tries('23505', insert, [marker]);
    await tries('23514', insert, [`wrong ${marker}`]);
    // Slow ones, and one that its time limit ends.
    await tries('answered', `SELECT '${marker}', pg_sleep(1.5)`);
    await tries('answered', 'SELECT $1::text, pg_sleep(1.1)', [marker]);
    await ask(client, 'BEGIN');
    await ask(client, 'SET LOCAL statement_timeout = 300');
    await tries('57014', 'SELECT $1::text, pg_sleep(5)', [marker]);
    await ask(client, 'ROLLBACK');
    // The caller was told the value itself, so there was something to keep out of the log.
    const messages = await Promise.all(
      told.map(([, work]) => work.then(String, (error: unknown) => (error as Error).message)),
    );
    assert.ok(messages.some((message) => message.includes(marker)));
  });
  // The pooler tells the option it refuses, with the value the caller gave it. That is all.
  assert.match(
    await entry({
      ...at(pooler, 'rcm_application', application),
      options: '-c work_mem=77MB',
    }),
    /^refused: unsupported startup parameter/,
  );
  const refusals = (): string[] =>
    logOf(pooler)
      .split('\n')
      .filter((line) => line.includes('77MB'));
  await until('the pooler logs the option it refuses', 20, () => refusals().length > 0);
  const rejected = refusals();
  assert.equal(rejected.length, 1);
  assert.match(rejected[0] ?? '', /unsupported startup parameter in options: work_mem=77MB$/);
  // The superuser's statements too, and one whose process dies: PostgreSQL tells of that.
  assert.throws(() => sql(`SELECT '${marker}'::integer`));
  assert.throws(() => sql(`DO $$ BEGIN RAISE WARNING '${marker}'; RAISE '${marker}'; END $$`));
  const dies = connected(at(pooler, 'rcm_application', application), (client) =>
    outcome(ask(client, `SELECT '${marker}', pg_sleep(9)`)),
  );
  const sleeping = `FROM pg_stat_activity WHERE query LIKE '%pg_sleep(9)%'
                     AND usename = 'rcm_application' AND state = 'active'`;
  await until('the statement runs', 10, () => sql(`SELECT count(*) ${sleeping}`) === '1');
  run(['exec', database, 'bash', '-c', `kill -ABRT ${sql(`SELECT pid ${sleeping}`)}`]);
  assert.notEqual(await dies, 'answered');
  await until('the end of the process is logged', 20, () =>
    logOf(database).includes('was terminated by signal 6'),
  );
  await until('the database is back', 20, () => {
    return attempted(['exec', database, 'rcm-health']).status === 0;
  });

  const logs = { database: logOf(database), pooler: logOf(pooler), second: logOf(second) };
  for (const [name, log] of Object.entries(logs)) {
    assert.ok(!log.includes(marker), `the log of the ${name} holds the marker`);
    assert.doesNotMatch(log, /pg_sleep|SELECT|INSERT|CREATE TABLE/, name);
    assert.ok(!log.includes('-----BEGIN'), name);
    assert.ok(!log.includes(token) && !log.includes(hash), name);
  }
  // What it does tell: who came, who went, and who was turned away.
  assert.match(logs.database, /rcm_migration@rcm LOG: {2}connection authorized/);
  assert.match(logs.database, /rcm_application@rcm LOG: {2}connection authorized/);
  assert.match(logs.database, /rcm_application@rcm LOG: {2}disconnection/);
  assert.match(
    logs.database,
    /rcm_migration@rcm FATAL: {2}Peer authentication failed for user "rcm_migration"/,
  );
  assert.match(logs.pooler, /login attempt: db=rcm user=rcm_application tls=TLSv1\.3/);
  assert.match(logs.pooler, /rcm_emergency@\S+ closing because: certificate authentication failed/);
});

test('deployed: each stops when told, and what was there is there again [ADR-001]', async () => {
  /** Tells a container to stop and returns how it ended, within the 10 seconds it has. */
  const stopped = async (container: string): Promise<string> => {
    run(['kill', '--signal=TERM', container]);
    await until(`${container} ends`, 10, () => exitOf(container).startsWith('exited'));
    return exitOf(container);
  };
  const setup = at(pooler, 'rcm_application', application);
  const server = sql('SELECT system_identifier FROM pg_control_system()');
  assert.equal(sql('SHOW max_connections'), '114');
  assert.equal(sql('SHOW data_checksums'), 'on');

  // A second server on the same data would destroy it: it does not start.
  const other = once(databaseOptions(volumes.data, volumes.socket), image, ['rcm-database']);
  assert.deepEqual(
    [other.status, other.stderr],
    [1, 'rcm-database: another container runs on this data folder\n'],
  );

  await connected(setup, async (holder) => {
    // A caller with an open transaction does not hold the shutdown up.
    await ask(holder, 'BEGIN');
    await ask(holder, 'SELECT 1');
    const already = logOf(database).length;
    assert.equal(await stopped(database), 'exited 0');
    run(['start', database]);
    await until('the database is healthy again', 60, () => isHealthy(database));
    const log = (): string => logOf(database).slice(already);
    await until('the database logs how it had ended', 20, () =>
      /database system was (shut down at|not properly shut down)/.test(log()),
    );
    assert.match(log(), /database system was shut down at/, 'it had ended cleanly');
    assert.doesNotMatch(log(), /not properly shut down/);
  });
  assert.equal(sql('SELECT system_identifier FROM pg_control_system()'), server);
  assert.equal(sql('SELECT count(*) FROM public.kept'), '1');
  // The pooler was not touched and serves again.
  const deadline = Date.now() + 15_000;
  let answer = await entry(setup);
  while (answer !== 'rcm_application is in' && Date.now() < deadline) {
    await pause(300);
    answer = await entry(setup);
  }
  assert.equal(answer, 'rcm_application is in');

  // The pooler, while one caller is idle and one never ends its transaction.
  await connected(setup, async () => {
    await connected(setup, async (holder) => {
      await ask(holder, 'BEGIN');
      await ask(holder, 'SELECT 1');
      assert.equal(await stopped(pooler), 'exited 0');
    });
  });
  // New certificates count from the pooler's next start: the old ones open nothing then.
  const old = application;
  assert.equal(inKeeper([...makes, '--replace']).status, 0);
  run(['start', pooler]);
  await until('the pooler is healthy again', 60, () => isHealthy(pooler));
  application = pairIn('/certificates/rcm_application');
  assert.equal(await entry(at(pooler, 'rcm_application', application)), 'rcm_application is in');
  assert.match(
    await entry(at(pooler, 'rcm_application', { ...old, ca: application.ca })),
    /^refused: /,
  );
  for (const container of [database, pooler]) {
    assert.equal(run(['inspect', '--format={{.State.OOMKilled}}', container]).trim(), 'false');
  }

  // A first start that was cut off is begun again; data of another kind is left alone.
  const cutOff = makeVolume('cut');
  const prepare = (command: string): Ended =>
    once([`--volume=${cutOff}:${inside.data}`], image, ['sh', '-c', command]);
  const folder = `${inside.data}/18/unfinished`;
  assert.equal(prepare(`mkdir -p ${folder} && echo half > ${folder}/PG_VERSION`).status, 0);
  const fresh = start('fresh', databaseOptions(cutOff, makeVolume('fresh')), image, 'rcm-database');
  // Told to stop in its first moments, it stops too, and the next start goes on from there.
  await until('it has begun', 20, () => {
    return attempted(['exec', fresh, 'test', '-e', `${inside.data}/lock`]).status === 0;
  });
  assert.equal(await stopped(fresh), 'exited 0');
  run(['start', fresh]);
  await until('the new database is healthy', 60, () => isHealthy(fresh));
  assert.equal(await stopped(fresh), 'exited 0');
  assert.equal(prepare(`mv ${inside.data}/18/docker ${inside.data}/18/moved`).status, 0);
  const strange = once(databaseOptions(cutOff, makeVolume('fresh')), image, ['rcm-database']);
  assert.deepEqual(
    [strange.status, strange.stderr],
    [1, 'rcm-database: the data folder holds something else than a database of version 18\n'],
  );
});

test('deployed: each stops when told as the first process of its container too [ADR-001]', async () => {
  const first = (container: string): string =>
    run(['exec', container, 'cat', '/proc/1/cmdline']).replaceAll('\0', ' ').trim();

  // The database, on data of its own: its first start, and one on what that left.
  const options = databaseOptions(makeVolume('data'), makeVolume('socket'));
  const made = await asDeployed('database', options, image, ['rcm-database'], async (server) => {
    await until('the database is healthy', 60, () => isHealthy(server));
    assert.equal(first(server), '/bin/sh /usr/local/bin/rcm-database');
    sqlIn(server, 'CREATE TABLE public.kept (n integer); INSERT INTO public.kept VALUES (7)');
    // A caller that is at work for longer than the stop may last does not hold it up.
    const works = 'SELECT pg_sleep(120)';
    const socket = `--host=${inside.socket}`;
    run(['exec', '--detach', server, 'psql', socket, '--dbname=rcm', `--command=${works}`]);
    const atWork = `SELECT count(*) FROM pg_stat_activity WHERE query = '${works}'`;
    await until('a caller is at work', 10, () => sqlIn(server, atWork) === '1');
  });
  assert.equal(made.status, 0, made.log);
  assert.ok(made.seconds < 25, `it took ${String(made.seconds)} s`);
  assert.match(made.log, /received fast shutdown request/);

  const again = await asDeployed('database', options, image, ['rcm-database'], async (server) => {
    await until('the database is healthy', 60, () => isHealthy(server));
    assert.equal(sqlIn(server, 'SELECT n FROM public.kept'), '7');
  });
  assert.equal(again.status, 0, again.log);
  assert.match(again.log, /database system was shut down at/, 'it had ended cleanly');
  assert.doesNotMatch(again.log, /recovery|not properly shut down|interrupted/);

  // The pooler, before the database of the other tests, while a transaction stays open.
  let holder: Client | undefined;
  try {
    const { status, seconds, log } = await asDeployed(
      'pooler',
      poolerOptions(volumes.certificates, volumes.socket),
      image,
      ['rcm-pooler'],
      async (door) => {
        await until('the pooler is healthy', 60, () => isHealthy(door));
        assert.equal(first(door), '/bin/sh /usr/local/bin/rcm-pooler');
        holder = new Client(at(door, 'rcm_application', application));
        holder.on('error', () => undefined);
        await holder.connect();
        await ask(holder, 'BEGIN');
        await ask(holder, 'SELECT 1');
      },
    );
    assert.equal(status, 0, log);
    assert.ok(seconds < 25, `it took ${String(seconds)} s`);
  } finally {
    await holder?.end().catch(() => undefined);
  }
});

test("deployed: the certificates are made once, last 90 days, and the authority's key is gone [LD-171]", async () => {
  const files = ['authority.crt', 'pooler/server.crt'].concat(
    Object.keys(numbers).map((role) => `${role}/client.crt`),
  );
  const found = Object.fromEntries(
    files.map((file) => [file, new X509Certificate(read(`/certificates/${file}`))]),
  );
  const authority = found['authority.crt'];
  const door = found['pooler/server.crt'];
  assert.ok(authority && door);
  for (const [file, certificate] of Object.entries(found)) {
    const days = (Date.parse(certificate.validTo) - Date.parse(certificate.validFrom)) / 86_400_000;
    assert.equal(days, 90, file);
    assert.ok(certificate.checkIssued(authority) && certificate.verify(authority.publicKey), file);
    assert.equal(certificate.publicKey.asymmetricKeyDetails?.namedCurve, 'prime256v1', file);
  }
  const about = ({ subject, ca, keyUsage, subjectAltName }: X509Certificate): unknown[] => [
    subject,
    ca,
    keyUsage,
    subjectAltName,
  ];
  assert.deepEqual(about(authority), ['CN=rcm stage 1 pooler door', true, undefined, undefined]);
  assert.deepEqual(about(door), [
    'CN=rcm stage 1 pooler',
    false,
    ['1.3.6.1.5.5.7.3.1'],
    'DNS:rcm-pooler, DNS:localhost',
  ]);
  for (const role of Object.keys(numbers)) {
    const certificate = found[`${role}/client.crt`];
    assert.ok(certificate);
    // No alternative name: the pooler would take one for the name of a role.
    assert.deepEqual(about(certificate), [`CN=${role}`, false, ['1.3.6.1.5.5.7.3.2'], undefined]);
  }
  for (const file of files.slice(1)) {
    const { stdout } = inKeeper(
      ['openssl', 'x509', '-in', `/certificates/${file}`, '-noout', '-ext'].concat(
        'basicConstraints,keyUsage',
      ),
    );
    assert.match(stdout, /Constraints: critical\s+CA:FALSE/, file);
    assert.match(stdout, /Key Usage: critical\s+Digital Signature\s*$/, file);
  }
  const { stdout: text } = inKeeper([
    'openssl',
    'x509',
    '-in',
    '/certificates/authority.crt',
    '-noout',
    '-text',
  ]);
  assert.match(text, /Basic Constraints: critical\s+CA:TRUE, pathlen:0/);
  assert.match(text, /Key Usage: critical\s+Certificate Sign\s*\n/);

  // One folder a process, closed to every other, with no key but its own.
  const listing = `cd /certificates/current && find . -printf '%m %U %P\\n' | LC_ALL=C sort -k 3`;
  const ofOne = (folder: string, owner: string, file: string): string[] => [
    `500 ${owner} ${folder}`,
    `400 ${owner} ${folder}/authority.crt`,
    `400 ${owner} ${folder}/${file}.crt`,
    `400 ${owner} ${folder}/${file}.key`,
  ];
  assert.deepEqual(inKeeper(['sh', '-c', listing]).stdout.trimEnd().split('\n'), [
    '755 0 ',
    '444 0 authority.crt',
    ...ofOne('pooler', '1101', 'server'),
    ...ofOne('rcm_application', '2001', 'client'),
    ...ofOne('rcm_emergency', '2002', 'client'),
    ...ofOne('rcm_job_bulk', '2007', 'client'),
    ...ofOne('rcm_job_interactive', '2005', 'client'),
    ...ofOne('rcm_job_normal', '2006', 'client'),
    ...ofOne('rcm_key_service', '2003', 'client'),
    ...ofOne('rcm_queue', '2004', 'client'),
    ...ofOne('rcm_resolve', '2001', 'client'),
  ]);

  /** Every private key of the container and its volumes, by the public half it belongs to. */
  const halves = (): string[] =>
    inKeeper([
      'sh',
      '-c',
      `{ find / -xdev -type f -size -20k -print0; find /certificates /dev/shm -type f -print0; } |
         xargs -0 grep -l -e '-----BEGIN .*PRIVATE KEY' 2>/dev/null |
         while read -r file; do openssl pkey -in "$file" -pubout -outform DER | sha256sum; done`,
    ])
      .stdout.split('\n')
      .map((line) => line.slice(0, 64));
  const half = (certificate: X509Certificate): string =>
    createHash('sha256')
      .update(certificate.publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex');
  const there = halves();
  assert.ok(there.includes(half(door)), 'the control: a key that is there is found');
  assert.ok(!there.includes(half(authority)), "the authority's key is still there");
  const inMemory = (): string => inKeeper(['ls', '-A', '/dev/shm']).stdout;
  assert.equal(inMemory(), '');

  const sums = (): string[] =>
    inKeeper(['sh', '-c', 'cd /certificates && sha256sum authority.crt pooler/* rcm_*/*'])
      .stdout.trim()
      .split('\n');
  const setsLeft = (): string =>
    inKeeper(['sh', '-c', 'ls -A /certificates | grep -Ec "^(set|[.])"']).stdout;
  const was = sums();
  assert.equal(was.length, 28);
  assert.deepEqual(inKeeper(makes), {
    status: 1,
    stdout: '',
    stderr:
      'rcm-certificates: /certificates already holds certificates: --replace makes all of them again\n',
  });
  assert.deepEqual(sums(), was);

  // Cut off at any point, the old set stands whole. The program that is named here waits
  // instead of working, so that the cut comes there.
  const waits = (program: string, when: string): string =>
    `mkdir /tmp/bin && printf '#!/bin/sh\\ncase "$*" in ${when}) touch /tmp/there; sleep 60;; esac\\n` +
    `exec /usr/bin/${program} "$@"\\n' > /tmp/bin/${program} && chmod 0755 /tmp/bin/${program}` +
    ` && PATH=/tmp/bin:$PATH && exec ${makes.join(' ')} --replace`;
  const mounts = [
    '--user=root',
    '--network=none',
    `--volume=${volumes.certificates}:/certificates`,
  ];
  for (const [program, when, signal, code] of [
    ['openssl', '*CN=rcm_emergency*', 'KILL', 137],
    ['sync', '*', 'KILL', 137],
    ['mv', '*', 'KILL', 137],
    ['chown', '*2002*', 'TERM', 3],
  ] as const) {
    const cut = start('cut', mounts, image, 'sh', '-c', waits(program, when));
    await until(`it is at ${program}`, 20, () => {
      return attempted(['exec', cut, 'test', '-e', '/tmp/there']).status === 0;
    });
    // While it works the authority's key is in memory, and nowhere else.
    const holders = `find / -xdev -name authority.key; find /dev/shm /certificates -name authority.key`;
    assert.match(
      run(['exec', cut, 'sh', '-c', holders]),
      /^\/dev\/shm\/authority\.\w+\/authority\.key\n$/,
    );
    run(['kill', `--signal=${signal}`, cut]);
    // The shell hears a signal when the program it waits for has ended.
    if (signal === 'TERM') run(['exec', cut, 'pkill', 'sleep']);
    await until('it ended', 20, () => exitOf(cut).startsWith('exited'));
    assert.equal(exitOf(cut), `exited ${String(code)}`, logOf(cut));
    assert.deepEqual(sums(), was, `cut off at ${program}`);
  }
  // Told to stop at the move itself, it ends what it does, and says so.
  let last = was;
  for (const signal of ['TERM', 'INT', 'HUP'] as const) {
    const told = start(
      'told',
      mounts,
      image,
      'sh',
      '-c',
      waits('mv', '*').replace('sleep 60', 'sleep 1.5'),
    );
    await until('it is at the move', 20, () => {
      return attempted(['exec', told, 'test', '-e', '/tmp/there']).status === 0;
    });
    run(['kill', `--signal=${signal}`, told]);
    await until('it ended', 20, () => exitOf(told).startsWith('exited'));
    assert.equal(exitOf(told), 'exited 0', logOf(told));
    assert.match(logOf(told), /^made in \/certificates[^\n]+\n$/);
    const now = sums();
    assert.equal(now.length, was.length, `a whole set after ${signal}`);
    assert.ok(!now.some((line) => last.includes(line)), signal);
    assert.equal(setsLeft(), '1\n', signal);
    last = now;
  }
  // What fails at the move or after it takes nothing away from under the link, and is told.
  for (const [program, does] of [
    ['rm', 'case "$*" in */set.*) exit 1;; esac; exec /usr/bin/rm "$@"'],
    ['mv', '/usr/bin/mv "$@"; exit 1'],
  ] as const) {
    const badly = once(mounts, image, [
      'sh',
      '-c',
      `mkdir /tmp/bin && printf '#!/bin/sh\\n${does}\\n' > /tmp/bin/${program}` +
        ` && chmod 0755 /tmp/bin/${program}` +
        ` && PATH=/tmp/bin:$PATH && exec ${makes.join(' ')} --replace`,
    ]);
    assert.equal(badly.status, 3, program);
    assert.match(badly.stderr, /the new certificates stand, but something after them failed\n$/);
    const now = sums();
    assert.equal(now.length, was.length, program);
    assert.ok(!now.some((line) => last.includes(line)), program);
    last = now;
  }
  // Without a place in memory for the authority's key none is made.
  const onDisk = once(['--ipc=none', ...mounts], image, [...makes, '--replace']);
  assert.deepEqual([onDisk.status, onDisk.stdout], [3, '']);
  assert.match(onDisk.stderr, /not in memory/);
  assert.deepEqual(sums(), last);
  // One that cannot write says so, and leaves neither a part nor the authority's key.
  const readOnly = once(
    ['--user=root', '--network=none', `--volume=${volumes.certificates}:/certificates:ro`],
    image,
    ['sh', '-c', `${makes.join(' ')} --replace; code=$?; ls -A /dev/shm; exit "$code"`],
  );
  assert.deepEqual([readOnly.status, readOnly.stdout], [3, '']);
  assert.match(readOnly.stderr, /nothing was changed/);
  // Nor one that fails when it has made most of them.
  const fails = inKeeper([
    'sh',
    '-c',
    `mkdir /tmp/bin && printf '#!/bin/sh\\nexit 1\\n' > /tmp/bin/sync && chmod 0755 /tmp/bin/sync &&
     PATH=/tmp/bin:$PATH ${makes.join(' ')} --replace`,
  ]);
  assert.equal(fails.status, 3);
  assert.equal(inMemory(), '');
  assert.deepEqual(sums(), last);
  assert.equal(setsLeft(), '1\n', 'what a cut or a failed run began is gone');

  // What a run that was killed left in memory goes with the next one, refused or not.
  const leaves = (): void => {
    inKeeper(['sh', '-c', 'mkdir /dev/shm/authority.old; echo key > /dev/shm/authority.old/x']);
    assert.notEqual(inMemory(), '');
  };
  leaves();
  assert.equal(inKeeper(makes).status, 1);
  assert.equal(inMemory(), '');
  leaves();

  // Two runs at a time would mix two sets, and one would take the other's authority away.
  const busy = inKeeper([
    'sh',
    '-c',
    `exec 9</certificates; flock 9; ${makes.join(' ')} --replace 9<&-`,
  ]);
  assert.deepEqual([busy.status, busy.stdout], [1, '']);
  assert.match(busy.stderr, /another run works on this folder/);
  const elsewhere = inKeeper([
    'sh',
    '-c',
    `mkdir -p /tmp/other; exec 8</dev/shm; flock 8; ${makes.join(' ').replace('/certificates', '/tmp/other')} 8<&-`,
  ]);
  assert.deepEqual([elsewhere.status, elsewhere.stdout], [1, '']);
  assert.match(elsewhere.stderr, /another run works in this container/);
  assert.notEqual(inMemory(), '', 'a run that is refused for another takes nothing of it');

  const replaced = inKeeper([...makes, '--replace']);
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.ok(!(replaced.stdout + replaced.stderr).includes('-----BEGIN'));
  const now = sums();
  assert.equal(now.length, last.length);
  assert.deepEqual(
    now.filter((line) => last.includes(line)),
    [],
    'a file of the old set is left',
  );
  assert.equal(setsLeft(), '1\n', 'one set is left');
  assert.equal(inMemory(), '');
  const newAuthority = new X509Certificate(read('/certificates/authority.crt'));
  assert.ok(!halves().includes(half(newAuthority)));

  // When they end.
  const ends = (folder: string): Ended => inKeeper(['rcm-certificates', '--ends', folder]);
  const fresh = ends('/certificates');
  assert.equal(fresh.status, 0);
  assert.match(fresh.stdout, /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ [a-z_/]+\.crt\n){10}$/);
  const [first = ''] = fresh.stdout.split(' ');
  assert.equal(Date.parse(first), Date.parse(newAuthority.validTo));
  for (const [days, status] of [
    ['31', 0],
    ['30', 1],
    ['10', 1],
  ] as const) {
    assert.equal(inKeeper([...makes, '--replace', '--days', days]).status, 0);
    assert.equal(ends('/certificates').status, status, `${days} days`);
  }
  // A whole set, but for what is put in the place of one certificate.
  const whole = 'cp --recursive --dereference /certificates /tmp/whole; cd /tmp/whole; ';
  const endsWith = (change: string): Ended => {
    assert.equal(inKeeper(['sh', '-c', `rm -rf /tmp/whole; ${whole}${change}`]).status, 0);
    return ends('/tmp/whole');
  };
  const ended = endsWith('cp /invented/ended/client.crt rcm_emergency/client.crt');
  assert.deepEqual([ended.status, ended.stderr], [2, ''], 'one of them has ended');
  assert.match(ended.stdout, /^([^\n]+\n){10}$/);
  assert.equal(ends('/etc').status, 2, 'a folder without certificates');
  // One of before a role was added. The pooler lets the role in, and nobody could knock as it.
  for (const role of Object.keys(numbers)) {
    const old = endsWith(`rm -r ${role}`);
    assert.equal(old.status, 2, role);
    assert.equal(
      old.stderr,
      'rcm-certificates: /tmp/whole does not hold a whole set of certificates\n',
    );
  }

  const [, , , names = '', ...owned] = makes;
  const named = ['--pooler-names', names];
  const wrong: string[][] = [
    [],
    ['/certificates', ...owned],
    ['certificates', ...named, ...owned],
    ['/nowhere', ...named, ...owned],
    ['/certificates', ...named],
    ['/certificates', ...named, ...owned.slice(0, 2)],
    ['--ends'],
    ...['*.example', 'a b', 'A', 'a,DNS:b', 'a,,b', 'a\nb', '', '-a'].map((name) =>
      ['/certificates', '--pooler-names', name].concat(owned),
    ),
    ...[
      ['--owner', 'rcm_application=2005'],
      ['--owner', 'rcm_migration=2005'],
      ['--owner'],
      ['--days', '0'],
      ['--days', '91'],
      ['--days', '9x'],
      ['--key', 'x'],
    ].map((more) => [...makes.slice(1), ...more]),
    // One folder a process: no number twice, and not the pooler's.
    ...['0', 'root', '', '2002', '1101'].map((number) =>
      ['/certificates', ...named, '--owner', `rcm_application=${number}`].concat(owned.slice(2)),
    ),
  ];
  const kept = sums();
  for (const words of wrong) {
    const { status, stdout, stderr } = inKeeper(['rcm-certificates', ...words, '--replace']);
    assert.deepEqual([status, stdout], [2, ''], JSON.stringify(words));
    assert.match(stderr, /^rcm-certificates: [^\n]+\n$/, JSON.stringify(words));
  }
  // Two roles have one number when they are named together, and no other two then or ever.
  const pair = 'rcm_application,rcm_resolve';
  const ofAnother = (role: string): string =>
    `the number of ${role} is that of the pooler or of another role`;
  for (const [given, together, reason] of [
    [{}, [], ofAnother('rcm_resolve')],
    [{ rcm_resolve: 2009, rcm_emergency: 2009 }, [], ofAnother('rcm_emergency')],
    [{ rcm_emergency: 2001 }, [pair], ofAnother('rcm_emergency')],
    [{ rcm_job_bulk: 2006 }, [pair], ofAnother('rcm_job_bulk')],
    [{ rcm_application: 1101, rcm_resolve: 1101 }, [pair], ofAnother('rcm_application')],
    [
      { rcm_resolve: 2009 },
      [pair],
      'the roles of --together have one number, and rcm_resolve another',
    ],
    [{}, ['rcm_application,rcm_emergency'], ofAnother('rcm_resolve')],
    [{}, [`${pair},rcm_other`], 'rcm_other of --together is not a role of the pooler'],
    [{}, [pair, pair], '--together is given twice'],
    [{}, ['rcm_application'], '--together takes two roles or more, with commas between'],
    [
      {},
      ['rcm_application, rcm_resolve'],
      '--together takes two roles or more, with commas between',
    ],
  ] as [Record<string, number>, string[], string][]) {
    const words = ['rcm-certificates', '/certificates', ...named]
      .concat(
        Object.entries({ ...numbers, ...given }).flatMap(([role, number]) => [
          '--owner',
          `${role}=${String(number)}`,
        ]),
      )
      .concat(together.flatMap((roles) => ['--together', roles]));
    assert.deepEqual(
      inKeeper([...words, '--replace']),
      { status: 2, stdout: '', stderr: `rcm-certificates: ${reason}\n` },
      JSON.stringify([given, together]),
    );
  }
  assert.deepEqual(sums(), kept);
  // The pooler does not tell capitals apart, so a role that has any gets no certificate.
  const capitals = once(['--user=root', '--network=none'], image, [
    'sh',
    '-c',
    `printf '"rcm_application" ""\\n"RCM_APPLICATION" ""\\n' > /etc/rcm/pgbouncer_users.txt
     exec rcm-certificates /run/rcm/certificates --pooler-names a --owner rcm_application=2001`,
  ]);
  assert.deepEqual(
    [capitals.status, capitals.stderr],
    [1, 'rcm-certificates: a role of the pooler is not a plain name in lower case\n'],
  );
});

test('deployed: the door of the keys and an identity get certificates of the same authority, and neither passes for another [LD-190]', () => {
  const folder = '/tmp/families';
  const own = makes.map((word) => (word === '/certificates' ? folder : word));
  const more = ['--key-door-names', 'rcm-keys', '--identity', 'api=1000'];
  const [command = ''] = own;
  assert.equal(inKeeper(['mkdir', folder]).status, 0);
  const ends = (...options: string[]): Ended => inKeeper([command, '--ends', folder, ...options]);

  // A set of before these options holds none of the two, and does not pass for one that does.
  assert.equal(inKeeper(own).status, 0);
  assert.equal(ends().status, 0);
  for (const options of [more, more.slice(0, 2), more.slice(2)]) {
    const { status, stderr } = ends(...options);
    assert.equal(status, 2, options.join(' '));
    assert.equal(stderr, `rcm-certificates: ${folder} does not hold a whole set of certificates\n`);
  }

  const longest = 'a'.repeat(32);
  const made = inKeeper([...own, ...more, '--identity', `${longest}=1007`, '--replace']);
  assert.deepEqual(made, {
    status: 0,
    stdout:
      `made in ${folder}, for 90 days: authority.crt pooler` +
      ` rcm_application rcm_resolve rcm_emergency rcm_queue rcm_job_interactive rcm_job_normal rcm_job_bulk rcm_key_service keys id_api id_${longest}\n`,
    stderr: '',
  });
  const whole = ends(...more, '--identity', `${longest}=1007`);
  assert.deepEqual([whole.status, whole.stderr], [0, '']);
  assert.match(
    whole.stdout,
    /rcm_key_service\/client\.crt\n\S+ keys\/server\.crt\n\S+ id_api\/client\.crt\n\S+ id_a+\/client\.crt\n$/,
  );
  // Those of before are asked for as before.
  assert.match(ends().stdout, /^([^\n]+\n){10}$/);

  const listing =
    `cd ${folder}/keys/ && find . -printf 'keys/%P %m %U\\n' | LC_ALL=C sort; ` +
    `cd ${folder}/id_api/ && find . -printf 'id_api/%P %m %U\\n' | LC_ALL=C sort`;
  assert.deepEqual(inKeeper(['sh', '-c', listing]).stdout.trimEnd().split('\n'), [
    'keys/ 500 2003',
    'keys/authority.crt 400 2003',
    'keys/server.crt 400 2003',
    'keys/server.key 400 2003',
    'id_api/ 500 1000',
    'id_api/authority.crt 400 1000',
    'id_api/client.crt 400 1000',
    'id_api/client.key 400 1000',
  ]);

  const authority = new X509Certificate(read(`${folder}/authority.crt`));
  const purposeOf = (file: string, purpose: string): number =>
    inKeeper(
      ['openssl', 'verify', '-CAfile', `${folder}/authority.crt`, '-purpose', purpose].concat(
        `${folder}/${file}`,
      ),
    ).status;
  for (const [part, file, subject, usage, name, isServer] of [
    ['keys', 'server', 'rcm stage 1 key door', '1.3.6.1.5.5.7.3.1', 'DNS:rcm-keys', true],
    ['id_api', 'client', 'id.api', '1.3.6.1.5.5.7.3.2', undefined, false],
  ] as const) {
    const certificate = new X509Certificate(read(`${folder}/${part}/${file}.crt`));
    assert.equal(certificate.subject, `CN=${subject}`);
    assert.deepEqual(
      [certificate.ca, certificate.keyUsage, certificate.subjectAltName],
      [false, [usage], name],
    );
    assert.ok(certificate.checkIssued(authority) && certificate.verify(authority.publicKey), part);
    assert.equal(read(`${folder}/${part}/authority.crt`), authority.toString());
    assert.ok(certificate.checkPrivateKey(createPrivateKey(read(`${folder}/${part}/${file}.key`))));
    assert.equal(purposeOf(`${part}/${file}.crt`, 'sslserver') === 0, isServer, part);
    assert.equal(purposeOf(`${part}/${file}.crt`, 'sslclient') === 0, !isServer, part);
  }
  assert.equal(inKeeper(['ls', '-A', '/dev/shm']).stdout, '', "the authority's key is gone");

  // A set that is made without them has neither.
  assert.equal(inKeeper([...own, '--replace']).status, 0);
  assert.deepEqual(inKeeper(['ls', folder]).stdout.trimEnd().split('\n'), [
    'authority.crt',
    'current',
    'pooler',
    ...Object.keys(numbers).sort(),
    inKeeper(['readlink', `${folder}/current`]).stdout.trim(),
  ]);

  const kept = inKeeper(['readlink', `${folder}/current`]).stdout;
  const refused = (options: string[], said: RegExp, status = 2): void => {
    const found = inKeeper([...own, ...options, '--replace']);
    assert.deepEqual([found.status, found.stdout], [status, ''], options.join(' '));
    assert.match(found.stderr, said, options.join(' '));
  };
  for (const value of [
    ...['', 'api', '=1000', 'api=', 'api=0', 'api=root', 'api=1000=1', 'api 1000', 'api=1000\n'],
    ...['Api=1000', 'api_2=1000', 'api-x=1000', 'id.api=1000', '../x=1000', 'a/b=1000'],
    `${longest}a=1000`,
  ]) {
    refused(['--identity', value], /^rcm-certificates: --identity takes <name>=<number>/);
  }
  refused(['--identity', 'rcm_application=1000'], /rcm_application is a role of the pooler\n$/);
  refused(['--identity', 'api=1000', '--identity', 'api=1000'], /api is given twice\n$/);
  // A number is one process, which is not two identities, nor the pooler.
  refused(['--identity', 'api=1000', '--identity', 'web=1000'], /the number of web is /);
  refused(['--identity', 'api=1101'], /the number of api is /);
  for (const names of ['', 'A', 'a b', 'a,,b', 'a,DNS:b', '*.a', 'a\nb']) {
    refused(['--key-door-names', names], /--key-door-names takes host names/);
  }
  // Under a name of the pooler the door of the keys could take the pooler's calls.
  refused(['--key-door-names', 'rcm-keys,localhost'], /localhost is a name of the pooler\n$/);
  for (const option of ['--identity', '--key-door-names']) {
    const { status, stderr } = inKeeper([...own, option]);
    assert.deepEqual([status, stderr], [2, `rcm-certificates: ${option} needs a value\n`]);
  }
  assert.equal(ends('--days', '3').status, 2);
  assert.equal(ends('--identity', 'api').status, 2);
  assert.equal(inKeeper(['readlink', `${folder}/current`]).stdout, kept);

  // A folder of a role would be that of an identity, of the door of the keys or of the pooler.
  for (const role of ['id_api', 'keys', 'pooler']) {
    const { status, stderr } = once(['--user=root', '--network=none'], image, [
      'sh',
      '-c',
      `printf '"${role}" ""\\n' > /etc/rcm/pgbouncer_users.txt
       exec ${command} /run/rcm/certificates --pooler-names a --owner ${role}=2001`,
    ]);
    assert.deepEqual(
      [status, stderr],
      [1, 'rcm-certificates: a role of the pooler has a name that is kept for another folder\n'],
    );
  }
  // Without the role of the key service nobody is known to hold its door.
  const nobodys = once(['--user=root', '--network=none'], image, [
    'sh',
    '-c',
    `printf '"rcm_application" ""\\n' > /etc/rcm/pgbouncer_users.txt
     exec ${command} /run/rcm/certificates --pooler-names a --owner rcm_application=2001 \
       --key-door-names rcm-keys`,
  ]);
  assert.deepEqual([nobodys.status, nobodys.stdout], [2, '']);
  assert.match(nobodys.stderr, /rcm_key_service is not a role of the pooler/);
});

test('deployed: the secret of the proofs is made once, for its identity alone, and outlives the certificates [LD-215]', () => {
  const folder = '/tmp/proofs';
  const own = makes.map((word) => (word === '/certificates' ? folder : word));
  const [command = ''] = own;
  const identity = ['--identity', 'api=1000'];
  // In the order of the stack, where the identity comes last.
  const asked = [...own, '--proof-secret', 'api', ...identity];
  const file = `${folder}/id_api/proof.secret`;
  /** The number of its bytes, its rights, its owner and its sum: never the bytes themselves. */
  const about = (): string =>
    inKeeper(['sh', '-c', `stat -L -c '%s %a %u %F' ${file} && sha256sum < ${file}`]).stdout;
  const secrets = (): string =>
    inKeeper(['sh', '-c', `cd ${folder}/current/ && find . -name '*secret*'`]).stdout;
  assert.equal(inKeeper(['mkdir', folder]).status, 0);

  // Certificates of before it get it beside them, and stay as they are.
  assert.equal(inKeeper([...own, ...identity]).status, 0);
  assert.equal(secrets(), '');
  const set = inKeeper(['readlink', `${folder}/current`]).stdout;
  const certificate = read(`${folder}/id_api/client.crt`);
  assert.deepEqual(inKeeper(asked), {
    status: 0,
    stdout: `made the secret of the proofs in ${folder}/id_api\n`,
    stderr: '',
  });
  const first = about();
  assert.match(first, /^32 400 1000 regular file\n[0-9a-f]{64} {2}-\n$/);
  assert.equal(secrets(), './id_api/proof.secret\n');
  assert.equal(inKeeper(['readlink', `${folder}/current`]).stdout, set);
  assert.equal(read(`${folder}/id_api/client.crt`), certificate);
  assert.equal(inKeeper(['stat', '-c', '%a %u', `${folder}/id_api/`]).stdout, '500 1000\n');

  // A second run finds it and changes nothing.
  assert.deepEqual(inKeeper(asked), {
    status: 1,
    stdout: '',
    stderr: `rcm-certificates: ${folder} already holds certificates: --replace makes all of them again\n`,
  });
  assert.equal(about(), first);

  // New certificates keep it, also when it is not asked for.
  for (const words of [asked, [...own, ...identity], asked]) {
    assert.equal(inKeeper([...words, '--replace']).status, 0);
    assert.equal(about(), first);
  }
  assert.notEqual(read(`${folder}/id_api/client.crt`), certificate);
  assert.equal(secrets(), './id_api/proof.secret\n');

  // One that was cut off before the file had its name is made again, whole.
  inKeeper(['sh', '-c', `rm ${folder}/id_api/proof.secret; echo x > ${folder}/id_api/.new`]);
  assert.equal(inKeeper(asked).status, 0);
  const second = about();
  assert.match(second, /^32 400 1000 regular file\n/);
  assert.notEqual(second, first);
  assert.equal(inKeeper(['ls', '-A', `${folder}/id_api/`]).stdout.includes('.new'), false);

  // With new certificates and none before, it comes with them.
  inKeeper(['rm', '-rf', folder]);
  inKeeper(['mkdir', folder]);
  assert.match(inKeeper(asked).stdout, /^made in /);
  assert.match(about(), /^32 400 1000 regular file\n/);

  for (const name of ['', 'web', 'api=1000', 'rcm_application', '../api', 'api\n']) {
    const { status, stderr } = inKeeper([...own, ...identity, '--proof-secret', name, '--replace']);
    assert.deepEqual(
      [status, stderr],
      [2, 'rcm-certificates: --proof-secret takes the name of an --identity\n'],
      JSON.stringify(name),
    );
  }
  assert.deepEqual(inKeeper([command, folder, '--proof-secret']).status, 2);
});

test('deployed: the image is built from the pinned parts and nothing fetched while building [ADR-001]', () => {
  // It was built without a network, by `buildImage`.
  assert.match(run(['exec', database, 'postgres', '--version']), /^postgres \(PostgreSQL\) 18\.7 /);
  assert.match(run(['exec', pooler, 'pgbouncer', '--version']), /^PgBouncer 1\.26\.2\n/);
  const settings =
    '{{.Config.User}} {{json .Config.Entrypoint}} {{json .Config.Cmd}} {{.Config.StopSignal}}';
  assert.match(
    run(['inspect', `--format=${settings}`, image]),
    /^postgres (null|\[\]) (null|\[\]) SIGTERM\n$/,
  );
  assert.equal(
    run(['exec', database, 'sh', '-c', 'id pgbouncer; id rcm_release; id rcm_keys_release']),
    'uid=1101(pgbouncer) gid=1100(rcm_socket) groups=1100(rcm_socket)\n' +
      'uid=1102(rcm_release) gid=1100(rcm_socket) groups=1100(rcm_socket)\n' +
      'uid=1104(rcm_keys_release) gid=1100(rcm_socket) groups=1100(rcm_socket)\n',
  );
  assert.equal(attempted(['exec', database, 'test', '-e', '/tmp/packages']).status, 1);
  // A package that is another one than the pinned stops the build.
  for (const file of ['libcares2.deb', 'libevent.deb', 'pgbouncer.deb']) {
    const changed = join(makeFolder(), 'context');
    cpSync(context, changed, { recursive: true });
    const path = join(changed, 'packages', file);
    writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from('x')]));
    assert.throws(() => buildImage('database', changed), new RegExp(`${file}: FAILED`), file);
  }
});

test('deployed: a pooler without a database gives up, and one that waits can be stopped [ADR-031]', async () => {
  const waiting = start(
    'waiting',
    poolerOptions(volumes.certificates, makeVolume('nobody')),
    image,
    'rcm-pooler',
  );
  await pause(1500);
  assert.equal(attempted(['exec', waiting, 'rcm-health']).status, 1, 'it does not serve yet');
  run(['kill', '--signal=TERM', waiting]);
  await until('the waiting pooler ends', 10, () => exitOf(waiting).startsWith('exited'));
  assert.equal(exitOf(waiting), 'exited 0');

  await until('the lonely pooler ends', 80, () => exitOf(alone).startsWith('exited'));
  assert.equal(exitOf(alone), 'exited 1');
  assert.equal(
    logOf(alone),
    'rcm-pooler: the database did not answer on its socket within 60 seconds\n',
  );
  const moments = run(['inspect', '--format={{.State.StartedAt}} {{.State.FinishedAt}}', alone])
    .trim()
    .split(' ')
    .map((moment) => Date.parse(moment));
  const waited = ((moments[1] ?? 0) - (moments[0] ?? 0)) / 1000;
  assert.ok(waited >= 59 && waited < 75, `it waited ${String(waited)} s`);
});
