import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { poolerPlace, startServer, type Pooler } from '@rcm/test-db';
import { Client, type DatabaseError, type QueryConfig, type QueryResultRow } from 'pg';
import { connectionCheck, renderBootstrap } from './bootstrap.ts';
import { margin, renderPooler, renderPoolerUsers, type PoolerPlace } from './pooler.ts';
import { logins, owners, type Login } from './roles.ts';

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
  pool: login.pool && { wait: 1000 },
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

/** How many connections of the role PostgreSQL still holds, once none or the time is over. */
async function connectionsLeft(role: string, within: number): Promise<string> {
  const until = Date.now() + within;
  for (;;) {
    const count = server.sql(
      database,
      `SELECT count(*) FROM pg_stat_activity WHERE usename = '${role}'`,
    );
    if (count === '0' || Date.now() > until) return count;
    await pause(100);
  }
}

const backend = async (client: Client): Promise<number> => {
  const [row] = await ask<{ pid: number }>(client, 'SELECT pg_backend_pid() AS pid');
  return row?.pid ?? 0;
};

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
max_db_connections = 62

[users]
rcm_application = pool_size=60 query_wait_timeout=2 query_timeout=12 idle_transaction_timeout=7 transaction_timeout=17
rcm_emergency = pool_size=2 query_wait_timeout=2 query_timeout=12 idle_transaction_timeout=7 transaction_timeout=17
`,
  );
  assert.equal(margin, 2000);

  // Every number comes from the role's own line, so the two cannot drift apart.
  const pooled = logins.filter(({ pool }) => pool !== null);
  assert.deepEqual(
    pooled.map(({ name }) => name),
    ['rcm_application', 'rcm_emergency'],
  );
  for (const { name, connections } of pooled) {
    assert.match(text, new RegExp(`^${name} = pool_size=${String(connections)} `, 'm'));
  }
  assert.doesNotMatch(text, /rcm_migration/);
  assert.equal(renderPoolerUsers(logins), '"rcm_application" ""\n"rcm_emergency" ""\n');

  // A role without a limit of its own gets none from the pooler either, and says so.
  const [first] = pooled;
  assert.ok(first);
  const unlimited = { ...first, limits: { ...first.limits, transaction: null } };
  assert.match(renderPooler([first], place), / transaction_timeout=/);
  assert.doesNotMatch(renderPooler([unlimited], place), / transaction_timeout=/);
  // A fraction of a second would be cut off, and half a second would become no limit.
  for (const wait of [500, 2500, 0]) {
    assert.throws(
      () => renderPooler([{ ...first, pool: { wait } }], place),
      /query_wait_timeout: \d+ ms is not a whole number of seconds/,
    );
  }
  assert.throws(
    () => renderPooler([{ ...first, limits: { ...first.limits, statement: 1500 } }], place),
    /query_timeout: 3500 ms is not a whole number of seconds/,
  );
  assert.throws(() => renderPooler([{ ...first, name: 'a b' }], place), /a b/);
  assert.throws(
    () => renderPooler(logins, { ...place, login: { auth_type: 'trust\npool_mode = session' } }),
    /auth_type/,
  );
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
                (SELECT count(*)::integer FROM pg_prepared_statements) AS prepared`,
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
      await connectionsLeft('rcm_emergency', 3 * connectionCheck),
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
  const log = pooler.log();
  for (const reason of ['query timeout', 'idle transaction timeout', 'transaction timeout']) {
    assert.match(log, new RegExp(`closing because: ${reason}`), reason);
  }
});

test('pooler: a pool made larger than the role may have is refused by PostgreSQL [ADR-031]', async () => {
  const declared = logins.find(({ name }) => name === 'rcm_emergency')?.connections ?? 0;
  const clients = await Promise.all(
    Array.from({ length: declared + 1 }, () => connected('rcm_emergency')),
  );
  try {
    // A connection that is still ending would count against the role and blur the case.
    await connectionsLeft('rcm_emergency', 3 * connectionCheck);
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
