import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { poolerPlace, startServer, type Pooler } from '@rcm/test-db';
import { Client, type DatabaseError, type QueryConfig, type QueryResultRow } from 'pg';
import { connectionCheck, renderBootstrap } from './bootstrap.ts';
import { margin, renderPooler, renderPoolerUsers, type PoolerPlace } from './pooler.ts';
import { logins, owners, type Login } from './roles.ts';
import { firmsSql, sampleSql } from './test-support/samples.ts';
import { migrationsSql, openerSql, opens } from './test-support/scope.ts';

const place: PoolerPlace = {
  ...poolerPlace,
  // The test server holds invented rows and no password: see `startServer`.
  login: { auth_type: 'trust', auth_file: `${poolerPlace.folder}/users.txt` },
};

/**
 * The roles as declared, with numbers a test can wait for: the application has one
 * connection, so that every transaction gets the connection another one just used.
 */
const small: Login[] = logins.map((login) => ({
  ...login,
  // The emergency role gets one more than PostgreSQL allows it, as a wrong file would.
  connections: login.name === 'rcm_application' ? 1 : login.connections + 1,
  limits: { ...login.limits, statement: 1000, idleInTransaction: 1000, transaction: 2000 },
  pool: login.pool && { wait: 1000, clients: login.name === 'rcm_application' ? 3 : 7 },
}));

const server = startServer();
let pooler: Pooler;
let database: string;
before(async () => {
  database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  // What no runtime role may do is allowed here, to see that the pooler clears it anyway.
  server.sql(
    database,
    `CREATE ROLE test_other;
     GRANT test_other TO rcm_application;
     GRANT TEMPORARY ON DATABASE ${database} TO rcm_application;
     GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO rcm_application;`,
  );
  pooler = await server.startPooler({
    config: renderPooler(small, place),
    users: renderPoolerUsers(small),
  });
});
after(() => {
  server.stop();
});

async function connected(role: string): Promise<Client> {
  const client = new Client({ connectionString: pooler.url(database, role) });
  // A connection the pooler ends says so here; without a listener it would end the process.
  client.on('error', () => undefined);
  await client.connect();
  return client;
}

/** The driver takes this setting; its published types do not name it yet. */
interface Extended extends QueryConfig {
  queryMode: 'extended';
}

/** One statement as the data package will send it: by the extended protocol, unnamed. */
async function ask<Row extends QueryResultRow = QueryResultRow>(
  client: Client,
  text: string,
): Promise<Row[]> {
  const config: Extended = { text, queryMode: 'extended' };
  const { rows } = await client.query<Row>(config);
  return rows;
}

/** The code of the refusal, its message when it has no code, or 'answered'. */
const outcome = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'answered',
    (error: unknown) => (error as DatabaseError).code ?? (error as Error).message,
  );

/**
 * How many connections of the role PostgreSQL holds that are not waiting in the pool, once
 * none or the time is over. One that the pooler hung up on is still counted against the
 * role until PostgreSQL has ended it, so a test that needs every connection waits here.
 */
async function busyLeft(role: string, within: number): Promise<string> {
  const until = Date.now() + within;
  for (;;) {
    const count = server.sql(
      database,
      `SELECT count(*) FROM pg_stat_activity WHERE usename = '${role}' AND state <> 'idle'`,
    );
    if (count === '0' || Date.now() > until) return count;
    await pause(100);
  }
}

const backend = async (client: Client): Promise<number> => {
  const [row] = await ask<{ pid: number }>(client, 'SELECT pg_backend_pid() AS pid');
  return row?.pid ?? 0;
};

test('roles: every login looks for a deadlock after its declared time, also through the pooler, and cannot change it [ADR-055]', async () => {
  const declared = {
    rcm_migration: '500ms',
    rcm_application: '100ms',
    rcm_resolve: '100ms',
    rcm_sign_in: '100ms',
    rcm_emergency: '100ms',
    rcm_queue: '1s',
    rcm_job_interactive: '1s',
    rcm_job_normal: '1s',
    rcm_job_bulk: '1s',
  };
  assert.deepEqual(
    Object.keys(declared),
    logins.map(({ name }) => name),
  );
  const found = await Promise.all(
    logins.map(async ({ name, pool }) => {
      const client =
        pool === null
          ? new Client({ connectionString: server.url(database, name) })
          : await connected(name);
      if (pool === null) await client.connect();
      try {
        const [row] = await ask<{ deadlock_timeout: string }>(client, 'SHOW deadlock_timeout');
        assert.equal(await outcome(ask(client, 'SET deadlock_timeout = 1')), '42501', name);
        return [name, row?.deadlock_timeout];
      } finally {
        await client.end();
      }
    }),
  );
  assert.deepEqual(Object.fromEntries(found), declared);
});

test('pooler: the generated file gives each pooled role its pool and no other role a line [ADR-031]', () => {
  const text = renderPooler(logins, place);
  assert.equal(
    text,
    `;; Made from roles.ts by renderPooler: change the role there, never this text.
[databases]
* = host=127.0.0.1 port=5432

[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 6432
auth_type = trust
auth_file = /tmp/pooler/users.txt
logfile = /tmp/pooler/log
pidfile = /tmp/pooler/pid
pool_mode = transaction
server_reset_query = DISCARD ALL
server_reset_query_always = 1
max_prepared_statements = 0
disable_pqexec = 1
server_login_retry = 1
max_db_connections = 84
client_login_timeout = 5
max_client_conn = 368

[users]
rcm_application = pool_size=60 max_user_client_connections=120 query_wait_timeout=2 query_timeout=14 idle_transaction_timeout=7 transaction_timeout=17
rcm_resolve = pool_size=5 max_user_client_connections=10 query_wait_timeout=2 query_timeout=14 idle_transaction_timeout=7 transaction_timeout=17
rcm_emergency = pool_size=2 max_user_client_connections=4 query_wait_timeout=2 query_timeout=14 idle_transaction_timeout=7 transaction_timeout=17
rcm_queue = pool_size=3 max_user_client_connections=6 query_wait_timeout=2 query_timeout=34 idle_transaction_timeout=7 transaction_timeout=62
rcm_job_interactive = pool_size=6 max_user_client_connections=12 query_wait_timeout=10 query_timeout=42 idle_transaction_timeout=7 transaction_timeout=62
rcm_job_normal = pool_size=4 max_user_client_connections=8 query_wait_timeout=10 query_timeout=42 idle_transaction_timeout=7 transaction_timeout=62
rcm_job_bulk = pool_size=4 max_user_client_connections=8 query_wait_timeout=10 query_timeout=42 idle_transaction_timeout=7 transaction_timeout=62
`,
  );
  assert.equal(margin, 2000);

  // Every number comes from the role's own line, so the two cannot drift apart.
  const pooled = logins.filter(({ pool }) => pool !== null);
  assert.deepEqual(
    pooled.map(({ name }) => name),
    [
      'rcm_application',
      'rcm_resolve',
      'rcm_emergency',
      'rcm_queue',
      'rcm_job_interactive',
      'rcm_job_normal',
      'rcm_job_bulk',
    ],
  );
  for (const { name, connections } of pooled) {
    assert.match(text, new RegExp(`^${name} = pool_size=${String(connections)} `, 'm'));
  }
  assert.doesNotMatch(text, /rcm_migration/);
  assert.equal(
    renderPoolerUsers(logins),
    '"rcm_application" ""\n"rcm_resolve" ""\n"rcm_emergency" ""\n"rcm_queue" ""\n' +
      '"rcm_job_interactive" ""\n"rcm_job_normal" ""\n"rcm_job_bulk" ""\n',
  );

  // A role without a limit of its own gets none from the pooler either, and says so.
  const [first] = pooled;
  assert.ok(first);
  const { pool } = first;
  assert.ok(pool);
  const unlimited = { ...first, limits: { ...first.limits, transaction: null } };
  assert.match(renderPooler([first], place), / transaction_timeout=/);
  assert.doesNotMatch(renderPooler([unlimited], place), / transaction_timeout=/);
  // A fraction of a second would be cut off, and half a second would become no limit.
  for (const wait of [500, 2500, 0]) {
    assert.throws(
      () => renderPooler([{ ...first, pool: { ...pool, wait } }], place),
      /query_wait_timeout: \d+ ms is not a whole number of seconds/,
    );
  }
  assert.throws(
    () => renderPooler([{ ...first, limits: { ...first.limits, statement: 1500 } }], place),
    /query_timeout: 5500 ms is not a whole number of seconds/,
  );
  assert.throws(() => renderPooler([{ ...first, name: 'a b' }], place), /a b/);
  // A statement may wait for a connection first, and the pooler counts that time too.
  assert.match(
    renderPooler([{ ...first, pool: { ...pool, wait: 5000 } }], place),
    / query_wait_timeout=5 query_timeout=17 /,
  );

  // One database by its name, or any: anything else is not written.
  for (const name of ['', 'a b', '* = host=x\na', 'pgbouncer', 'A', '*']) {
    assert.throws(() => renderPooler({ [name]: logins }, place), /is not the name of a/, name);
  }

  // Alone in its container it writes no file and opens no socket beside its port.
  const alone = renderPooler(logins, { ...place, folder: null });
  assert.match(alone, /^unix_socket_dir =$/m);
  assert.doesNotMatch(alone, /logfile|pidfile/);

  // Nothing of a place or a role reaches the file unless it is plain: a space in a host
  // would name another user to connect as, and a line break would add a setting.
  const refused: [string, PoolerPlace | Login[], RegExp][] = [
    [
      'a setting in a value',
      { ...place, login: { auth_type: 'trust\npool_mode = session' } },
      /auth_type/,
    ],
    ['a space in a value', { ...place, login: { auth_file: '/tmp/a b' } }, /auth_file/],
    ['a setting name', { ...place, login: { 'auth_type = any\nx': 'trust' } }, /login setting/],
    ['any role let in', { ...place, login: { auth_type: 'any' } }, /auth_type/],
    ['a user in the host', { ...place, server: { host: 'h user=postgres', port: 5432 } }, /host/],
    ['a line break in the folder', { ...place, folder: '/tmp/x\npool_mode = session' }, /folder/],
    ['an address', { ...place, listen: { address: '* ', port: 6432 } }, /address/],
    ['a port', { ...place, listen: { address: '0.0.0.0', port: 0 } }, /port/],
    ['a port of the server', { ...place, server: { host: 'h', port: 5432.5 } }, /port/],
    ['a role twice', [first, first], /rcm_application is declared twice/],
    ['no connection', [{ ...first, connections: 0 }], /connections/],
    ['a negative pool', [{ ...first, connections: -1 }], /connections/],
    ['half a connection', [{ ...first, connections: 1.5 }], /connections/],
    // Fewer callers than connections would leave part of the pool out of reach.
    ['fewer callers than its pool', [{ ...first, pool: { ...pool, clients: 59 } }], /clients/],
  ];
  for (const [what, wrong, message] of refused) {
    assert.throws(
      () => (Array.isArray(wrong) ? renderPooler(wrong, place) : renderPooler(logins, wrong)),
      message,
      what,
    );
  }
});

test('pooler: each database that is named has the limit of its own roles, and none is shared [ADR-031, LD-181]', () => {
  const [, application, emergency] = logins;
  assert.ok(application && emergency);
  const other: Login = { ...emergency, name: 'other_service', connections: 3 };
  const text = renderPooler({ rcm: logins, other: [other] }, place);
  assert.match(
    text,
    /^\[databases\]\nrcm = host=127\.0\.0\.1 port=5432 max_db_connections=84\nother = host=127\.0\.0\.1 port=5432 max_db_connections=3\n\n/m,
  );
  // The one for all databases would be the smaller of the two for one of them.
  assert.equal(text.match(/max_db_connections/g)?.length, 2);
  // Every caller of every role, and room for those who are still logging in.
  const callers = 120 + 10 + 4 + 6 + 12 + 8 + 8 + (emergency.pool?.clients ?? 0) + 200;
  assert.match(text, new RegExp(`^max_client_conn = ${String(callers)}$`, 'm'));
  assert.match(
    text,
    /^\[users\]\nrcm_application = .*\nrcm_resolve = .*\nrcm_emergency = .*\n(?:rcm_(?:queue|job_\w+) = .*\n){4}other_service = .*\n$/m,
  );
  // The pooler knows a role by its name alone, so one role has one pool size and one door.
  assert.throws(
    () => renderPooler({ rcm: logins, other: [application] }, place),
    /rcm_application is declared twice/,
  );
});

test('pooler: a database without a pooled login is refused, whose limit would be none at all [LD-181]', () => {
  // Written as 0, which the pooler reads as "no limit".
  const direct = logins.filter(({ pool }) => pool === null);
  assert.deepEqual(
    direct.map(({ name }) => name),
    ['rcm_migration', 'rcm_sign_in'],
  );
  for (const nobody of [direct, []]) {
    assert.throws(() => renderPooler({ rcm: logins, other: nobody }, place), /other: no login/);
    assert.throws(() => renderPooler(nobody, place), /no login of it goes through the pooler/);
  }
});

test('pooler: a template, or a name that PostgreSQL would cut off, is not a database [LD-181]', () => {
  const longest = 'a'.repeat(63);
  assert.match(renderPooler({ [longest]: logins }, place), new RegExp(`^${longest} = `, 'm'));
  for (const name of ['template0', 'template1', `${longest}a`]) {
    assert.throws(() => renderPooler({ [name]: logins }, place), /is not the name of a/, name);
  }
});

test('pooler: a pooled role is served; the migration login and a role that is not declared are refused [ADR-031]', async () => {
  const client = await connected('rcm_application');
  try {
    assert.deepEqual(await ask(client, 'SELECT current_user AS role'), [
      { role: 'rcm_application' },
    ]);
  } finally {
    await client.end();
  }
  for (const role of ['rcm_migration', 'rcm_owner_tables', 'postgres']) {
    await assert.rejects(connected(role), /authentication failed/, role);
  }
  assert.match(pooler.log(), /no such user: rcm_migration/);
});

test('pooler: what one transaction left is gone for the next client [ADR-031]', async () => {
  const [first, second] = await Promise.all([
    connected('rcm_application'),
    connected('rcm_application'),
  ]);
  try {
    await ask(first, 'BEGIN');
    await ask(first, `SET test.kept = 'mine'`);
    await ask(first, `SET search_path = pg_temp`);
    await ask(first, 'SET statement_timeout = 0');
    await ask(first, 'SELECT pg_advisory_lock(42)');
    await ask(first, 'PREPARE mine AS SELECT 1');
    await ask(first, 'CREATE TEMPORARY TABLE left_behind (x integer)');
    await ask(first, 'DECLARE kept_open CURSOR WITH HOLD FOR SELECT 1');
    await ask(first, 'LISTEN kept_channel');
    await ask(first, 'SET ROLE test_other');
    const used = await backend(first);
    await ask(first, 'COMMIT');

    // The same server connection, as the pool holds one.
    assert.equal(await backend(second), used);
    assert.deepEqual(
      await ask(
        second,
        `SELECT current_user AS role,
                current_setting('test.kept', true) AS kept,
                current_setting('search_path') AS path,
                current_setting('statement_timeout') AS statement,
                (SELECT count(*)::integer FROM pg_locks WHERE locktype = 'advisory') AS locks,
                (SELECT count(*)::integer FROM pg_prepared_statements) AS prepared,
                (SELECT count(*)::integer FROM pg_cursors WHERE name = 'kept_open') AS cursors,
                (SELECT count(*)::integer FROM pg_listening_channels()) AS channels`,
      ),
      [
        {
          role: 'rcm_application',
          // What the role itself is given comes back, not what the transaction set.
          kept: '',
          path: 'pg_catalog, pg_temp',
          statement: '10s',
          locks: 0,
          prepared: 0,
          cursors: 0,
          channels: 0,
        },
      ],
    );
    assert.equal(await outcome(ask(second, 'EXECUTE mine')), '26000');
    assert.equal(await outcome(ask(second, 'SELECT FROM left_behind')), '42P01');

    // The same after a transaction that was rolled back: a lock of the session and a
    // prepared statement outlive a rollback, and still do not reach the next client.
    await ask(first, 'BEGIN');
    await ask(first, 'SELECT pg_advisory_lock(43)');
    await ask(first, 'PREPARE again AS SELECT 1');
    await ask(first, 'ROLLBACK');
    assert.deepEqual(
      await ask(
        second,
        `SELECT (SELECT count(*)::integer FROM pg_locks WHERE locktype = 'advisory') AS locks,
                (SELECT count(*)::integer FROM pg_prepared_statements) AS prepared`,
      ),
      [{ locks: 0, prepared: 0 }],
    );
  } finally {
    await Promise.all([first.end(), second.end()]);
  }
});

test('pooler: a statement prepared by one client cannot be run by the next, and a named one fails on its second use [ADR-031]', async () => {
  const [first, second] = await Promise.all([
    connected('rcm_application'),
    connected('rcm_application'),
  ]);
  try {
    const named = async (client: Client, text: string): Promise<QueryResultRow[]> => {
      const { rows } = await client.query<QueryResultRow>({ name: 'shared_name', text });
      return rows;
    };
    assert.deepEqual(await named(first, 'SELECT 1 AS mine'), [{ mine: 1 }]);
    // The other client gets its own answer under the same name, not the first one's.
    assert.deepEqual(await named(second, 'SELECT 2 AS mine'), [{ mine: 2 }]);
    // The driver now only names the statement, and no connection knows it: closed and loud.
    assert.equal(await outcome(named(first, 'SELECT 1 AS mine')), '26000');
  } finally {
    await Promise.all([first.end(), second.end()]);
  }
});

test('pooler: a statement sent by the simple protocol is refused [ADR-031]', async () => {
  const client = await connected('rcm_application');
  try {
    assert.match(await outcome(client.query('SELECT 1')), /^08P01$|PQexec disallowed/);
  } finally {
    await client.end().catch(() => undefined);
  }
  assert.match(pooler.log(), /PQexec disallowed/);
});

test('pooler: a full pool answers busy after the wait, and other roles go on [ADR-031]', async () => {
  const [holder, waiter, other] = await Promise.all([
    connected('rcm_application'),
    connected('rcm_application'),
    connected('rcm_emergency'),
  ]);
  try {
    await ask(holder, 'BEGIN');
    await ask(holder, 'SELECT 1');
    const began = Date.now();
    const waited = outcome(ask(waiter, 'SELECT 1'));
    // The other role has its own pool and is answered while the first one is full.
    assert.deepEqual(await ask(other, 'SELECT 1 AS one'), [{ one: 1 }]);
    assert.match(await waited, /^08P01$|query_wait_timeout/);
    assert.ok(Date.now() - began >= 900, 'it was refused before the wait was over');
    assert.match(pooler.log(), /query_wait_timeout/);
    await ask(holder, 'COMMIT');

    const next = await connected('rcm_application');
    try {
      assert.deepEqual(await ask(next, 'SELECT 1 AS one'), [{ one: 1 }]);
    } finally {
      await next.end();
    }
  } finally {
    await Promise.all([holder, waiter, other].map((client) => client.end().catch(() => undefined)));
  }
});

test('pooler: a client that lifted its own limit is still ended [ADR-031]', async () => {
  const ended = /^08P01$|^57P01$|timeout|terminat|Connection/i;
  // One statement that would sleep for a minute.
  const sleeps = async (client: Client): Promise<string> => {
    await ask(client, 'BEGIN');
    await ask(client, 'SET LOCAL statement_timeout = 0');
    await ask(client, 'SET LOCAL transaction_timeout = 0');
    return outcome(ask(client, 'SELECT pg_sleep(60)'));
  };
  // A transaction that is left open and does nothing.
  const idles = async (client: Client): Promise<string> => {
    await ask(client, 'BEGIN');
    await ask(client, 'SET LOCAL idle_in_transaction_session_timeout = 0');
    await ask(client, 'SET LOCAL transaction_timeout = 0');
    await pause(1000 + margin + 1000);
    return outcome(ask(client, 'SELECT 1'));
  };
  // A transaction of short statements that never ends.
  const keeps = async (client: Client): Promise<string> => {
    await ask(client, 'BEGIN');
    await ask(client, 'SET LOCAL transaction_timeout = 0');
    for (let round = 0; round < 100; round += 1) {
      const answer = await outcome(ask(client, 'SELECT pg_sleep(0.1)'));
      if (answer !== 'answered') return answer;
    }
    return 'never ended';
  };
  const [sleeper, idler] = await Promise.all([
    connected('rcm_emergency'),
    connected('rcm_emergency'),
  ]);
  try {
    const [slept, idled] = await Promise.all([sleeps(sleeper), idles(idler)]);
    assert.match(slept, ended, 'a statement');
    assert.match(idled, ended, 'an idle transaction');
    // The pooler only hangs up. PostgreSQL has to notice it, or the statement would run
    // on for its minute and keep one of the role's few connections.
    assert.equal(
      await busyLeft('rcm_emergency', 3 * connectionCheck),
      '0',
      'a statement whose caller was hung up on is still running',
    );
  } finally {
    await Promise.all([sleeper, idler].map((client) => client.end().catch(() => undefined)));
  }
  const keeper = await connected('rcm_emergency');
  try {
    assert.match(await keeps(keeper), ended, 'a whole transaction');
  } finally {
    await keeper.end().catch(() => undefined);
  }
  assert.equal(await busyLeft('rcm_emergency', 3 * connectionCheck), '0');
  const log = pooler.log();
  for (const reason of ['query timeout', 'idle transaction timeout', 'transaction timeout']) {
    assert.match(log, new RegExp(`closing because: ${reason}`), reason);
  }
});

test('pooler: a role that fills its own places leaves the other role its places [ADR-031]', async () => {
  const places = small.find(({ name }) => name === 'rcm_application')?.pool?.clients ?? 0;
  // Callers that only stay connected, with no transaction open.
  const waiting = await Promise.all(
    Array.from({ length: places }, () => connected('rcm_application')),
  );
  try {
    await assert.rejects(connected('rcm_application'), /max_user_client_connections/);
    const other = await connected('rcm_emergency');
    try {
      assert.deepEqual(await ask(other, 'SELECT 1 AS one'), [{ one: 1 }]);
    } finally {
      await other.end();
    }
  } finally {
    await Promise.all(waiting.map((client) => client.end()));
  }
});

test('pooler: after its callers went away in a statement, a role works again within seconds [ADR-031]', async () => {
  const declared = logins.find(({ name }) => name === 'rcm_emergency')?.connections ?? 0;
  // The test before this one ends with a hang-up of its own.
  assert.equal(await busyLeft('rcm_emergency', 5 * connectionCheck), '0');
  const gone = await Promise.all(
    Array.from({ length: declared }, () => connected('rcm_emergency')),
  );
  // Every connection the role may have is busy when its caller hangs up.
  const asked = gone.map((client) =>
    outcome(ask(client, 'BEGIN').then(() => ask(client, 'SELECT pg_sleep(8)'))),
  );
  // Not before every one of them is running: a slow machine needs more than a moment.
  const running = `SELECT count(*) FROM pg_stat_activity
                    WHERE usename = 'rcm_emergency' AND state = 'active' AND query LIKE '%pg_sleep%'`;
  const latest = Date.now() + 11_000;
  while (server.sql(database, running) !== String(declared)) {
    if (Date.now() > latest) {
      const answers = await Promise.all(
        asked.map((one) => Promise.race([one, pause(10).then(() => 'still running')])),
      );
      const seen = server.sql(
        database,
        `SELECT string_agg(usename || ' ' || state || ' ' || left(query, 20), ' | ')
           FROM pg_stat_activity WHERE usename LIKE 'rcm%'`,
      );
      const said = pooler
        .log()
        .split('\n')
        .filter((line) => /emergency|WARNING|ERROR/.test(line))
        .slice(-8)
        .map(
          (line) =>
            line.slice(11, 23) +
            line.slice(line.indexOf(']') + 1).replace(/[CS]-0x[0-9a-f]+: test_\d+\//, ''),
        )
        .join(' ## ');
      assert.fail(`not started: ${answers.join(', ')}; held: ${seen}; log: ${said}`);
    }
    await pause(100);
  }
  // With a statement running, the driver ends by closing the socket.
  await Promise.all(gone.map((client) => client.end()));
  await Promise.all(asked);

  // PostgreSQL still counts the old connections for a moment and refuses a new one. The
  // pooler must ask again soon, not answer "failing" for a quarter of a minute.
  const began = Date.now();
  let answer = '';
  while (answer !== 'answered' && Date.now() - began < 12_000) {
    const next = await connected('rcm_emergency').catch(() => null);
    if (next !== null) {
      answer = await outcome(ask(next, 'SELECT 1'));
      await next.end().catch(() => undefined);
    }
    if (answer !== 'answered') await pause(200);
  }
  assert.equal(answer, 'answered');
  assert.ok(
    Date.now() - began < 5000,
    `the role was shut out for ${String(Date.now() - began)} ms`,
  );
});

test('pooler: a pool made larger than the role may have is refused by PostgreSQL [ADR-031]', async () => {
  const declared = logins.find(({ name }) => name === 'rcm_emergency')?.connections ?? 0;
  const clients = await Promise.all(
    Array.from({ length: declared + 1 }, () => connected('rcm_emergency')),
  );
  try {
    // A connection that is still ending would count against the role and blur the case.
    assert.equal(await busyLeft('rcm_emergency', 5 * connectionCheck), '0');
    // As many open transactions as the role may have connections, each holding one.
    const [last, ...holders] = clients.toReversed();
    assert.ok(last);
    for (const holder of holders) await ask(holder, 'BEGIN');
    // The pool has room for one more and PostgreSQL has not: the caller gets no connection.
    assert.notEqual(await outcome(ask(last, 'SELECT 1')), 'answered');
    assert.match(pooler.log(), /too many connections for role "rcm_emergency"/);
  } finally {
    await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
  }
});

test('scope: the next transaction on a pooled connection has no scope [ADR-002]', async () => {
  const firm = '0193a000-0000-7000-8000-00000000000a';
  const scoped = server.createDatabase();
  server.sql(scoped, renderBootstrap(owners, logins));
  server.sql(scoped, migrationsSql);
  server.sql(scoped, openerSql);
  server.sql(scoped, sampleSql);
  server.sql(scoped, firmsSql(firm));
  server.sql(
    scoped,
    `INSERT INTO sample.claim_event (firm_id, practice_id, note)
     VALUES ('${firm}', '0193a000-0000-7000-8000-000000000010', 'kept')`,
  );
  interface Facts {
    process: number;
    firm: string | null;
    rows: number;
    head: string | null;
  }
  const facts = `SELECT pg_backend_pid() AS process, platform.scope_firm()::text AS firm,
                        (SELECT count(*)::integer FROM sample.claim_event) AS rows,
                        current_setting('rcm.scope_head', true) AS head`;
  const one = async (client: Client): Promise<Facts> => {
    const [row] = await ask<Facts>(client, facts);
    assert.ok(row);
    return row;
  };
  const caller = async (): Promise<Client> => {
    const client = new Client({ connectionString: pooler.url(scoped, 'rcm_application') });
    client.on('error', () => undefined);
    await client.connect();
    return client;
  };

  const client = await caller();
  const other = await caller();
  try {
    await ask(client, 'BEGIN');
    await client.query(opens({ firm, all: true }));
    const inScope = await one(client);
    assert.deepEqual([inScope.firm, inScope.rows], [firm, 1]);
    await ask(client, 'COMMIT');

    // The pool of the role holds one connection, so each of these is on the same one.
    const without = { process: inScope.process, firm: null, rows: 0 };
    await ask(client, 'BEGIN');
    const next = await one(client);
    assert.deepEqual({ ...next, head: undefined }, { ...without, head: undefined });
    assert.ok(!next.head, 'the carrier went with its transaction');
    // The head of the transaction before, put back by hand, opens nothing.
    await client.query(`SELECT set_config('rcm.scope_head', $1, true)`, [inScope.head]);
    assert.deepEqual([(await one(client)).firm, (await one(client)).rows], [null, 0]);
    await ask(client, 'ROLLBACK');

    const alone = await one(client);
    assert.deepEqual([alone.process, alone.firm, alone.rows], [inScope.process, null, 0]);
    const another = await one(other);
    assert.deepEqual([another.process, another.firm, another.rows], [inScope.process, null, 0]);

    // A scope with no practice in its list reads the firm and no row of a practice.
    await ask(other, 'BEGIN');
    await other.query(opens({ firm }));
    const empty = await one(other);
    assert.deepEqual([empty.firm, empty.rows], [firm, 0]);
    await ask(other, 'COMMIT');
  } finally {
    await client.end();
    await other.end();
  }
});
