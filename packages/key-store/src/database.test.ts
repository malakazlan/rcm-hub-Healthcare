import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { after, before, test, type TestContext } from 'node:test';
import { inspect } from 'node:util';
import { startServer } from '@rcm/test-db';
import {
  KeyDatabaseError,
  keyStore,
  openKeyDatabase,
  type KeyDatabase,
  type KeyDatabaseOptions,
} from './index.ts';
import { as, keyDatabase } from './test-support/keys.ts';

const server = startServer();
after(() => {
  server.stop();
});
let keys = '';
before(async () => {
  keys = await keyDatabase(server);
});

const service = (): string => server.url(keys, 'rcm_key_service');

function opened(t: TestContext, options: Partial<KeyDatabaseOptions> = {}): KeyDatabase {
  const database = openKeyDatabase({ connectionString: service(), connections: 2, ...options });
  t.after(() => database.end());
  return database;
}

/** What the work of a transaction ended in: the code and the rule of its error. */
async function endOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'kept';
  } catch (error) {
    if (!(error instanceof KeyDatabaseError)) return `not ours: ${String(error)}`;
    return [error.code ?? 'no code', ...(error.constraint === null ? [] : [error.constraint])].join(
      ' ',
    );
  }
}

const add = `INSERT INTO keys.leaf_key (kind, firm, version, wrapped, wrapped_by_version)
  VALUES ('data', $1, $2, pg_catalog.decode(pg_catalog.repeat('ab', 81), 'hex'), 1)`;
const count = (firm: string): string =>
  server.sql(keys, `SELECT count(*) FROM keys.leaf_key WHERE firm = '${firm}'`);
const firm = (tail: string): string => `0193a000-0000-7000-8000-00000000d0${tail}`;

test('key store: the work of a transaction is kept whole or not at all [SR-P4-045]', async (t) => {
  const database = opened(t, { connections: 1 });
  const first = await database.transaction((query) => query('SELECT pg_backend_pid() AS pid'));
  const answer = await database.transaction(async (query) => {
    await query(add, [firm('01'), 1]);
    await query(add, [firm('01'), 2]);
    return query<{ n: number }>(
      'SELECT count(*)::integer AS n FROM keys.leaf_key WHERE firm = $1',
      [firm('01')],
    );
  });
  assert.deepEqual(answer, [{ n: 2 }]);
  assert.equal(count(firm('01')), '2');

  // Work that throws, and a statement that is refused, even when the work goes on.
  const mine = new Error('of the work');
  await assert.rejects(
    database.transaction(async (query) => {
      await query(add, [firm('02'), 1]);
      throw mine;
    }),
    (error) => error === mine,
  );
  const twice = database.transaction(async (query) => {
    await query(add, [firm('02'), 1]);
    await query(add, [firm('02'), 1]);
  });
  assert.equal(await endOf(twice), '23505 leaf_key_version');
  const wentOn = database.transaction(async (query) => {
    await query(add, [firm('02'), 1]);
    await query(add, [firm('02'), 0]).catch(() => undefined);
  });
  assert.equal(await endOf(wentOn), 'no code');
  assert.equal(count(firm('02')), '0');

  // One connection served all of it, and is outside a transaction again.
  const pid = await database.transaction((query) => query('SELECT pg_backend_pid() AS pid'));
  assert.deepEqual(pid, first);
  await database.transaction((query) => query(add, [firm('02'), 1]));
  assert.equal(count(firm('02')), '1');
});

test('key store: an error of the database says nothing of a row or a statement [ADR-021]', async (t) => {
  const database = opened(t);
  const error = await database
    .transaction((query) => query(add, [firm('03'), 256]))
    .then(
      () => assert.fail('it was taken'),
      (thrown: unknown) => thrown,
    );
  assert.ok(error instanceof KeyDatabaseError);
  assert.equal(error.message, 'the database of the keys did not do it');
  assert.equal(error.cause, undefined);
  const said = inspect(error, { depth: null, showHidden: true });
  for (const part of [firm('03'), 'abab', 'INSERT', 'leaf_key (', 'Failing row']) {
    assert.ok(!said.includes(part), part);
  }
});

test(
  'key store: a database that does not answer is waited for within a limit [NFR-RES-09]',
  { timeout: 60_000 },
  async (t) => {
    // It takes the connection and says nothing.
    const open = new Set<Socket>();
    const silent = createServer((socket) => {
      open.add(socket.on('error', () => undefined));
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      for (const socket of open) socket.destroy();
      silent.close();
    });
    const { port } = silent.address() as AddressInfo;
    const nobody = opened(t, {
      connectionString: `postgres://rcm_key_service@127.0.0.1:${String(port)}/keys`,
      waitForConnection: 200,
    });
    assert.equal(await endOf(nobody.transaction((query) => query('SELECT 1'))), 'no code');

    // It is connected and the answer does not come: the connection is not used again.
    const slow = opened(t, { connections: 1, waitForAnswer: 200 });
    const pid = async (): Promise<unknown> =>
      slow.transaction(async (query) => (await query('SELECT pg_backend_pid() AS pid'))[0]);
    const first = await pid();
    assert.deepEqual(await pid(), first);
    assert.equal(await endOf(slow.transaction((query) => query('SELECT pg_sleep(30)'))), 'no code');
    assert.notDeepEqual(await pid(), first);

    // Every connection is in use.
    const busy = opened(t, { connections: 1, waitForConnection: 200 });
    const release = Promise.withResolvers<undefined>();
    const taken = Promise.withResolvers<undefined>();
    const holder = busy.transaction(async (query) => {
      await query('SELECT 1');
      taken.resolve(undefined);
      await release.promise;
    });
    await taken.promise;
    assert.equal(await endOf(busy.transaction((query) => query('SELECT 1'))), 'no code');
    release.resolve(undefined);
    await holder;
  },
);

test('key store: why the database did not do it is one word of ours, and none of the driver [LD-187]', async (t) => {
  const missing = '/nowhere/Seeded.crt';
  const heard = async (
    connectionString: string,
    options: Partial<KeyDatabaseOptions> = {},
  ): Promise<{ why: string; said: string }> => {
    const database = opened(t, { connectionString, ...options });
    const error = await database
      .transaction((query) => query('SELECT 1'))
      .then(
        () => assert.fail('it was done'),
        (thrown: unknown) => thrown,
      );
    assert.ok(error instanceof KeyDatabaseError);
    return { why: error.why, said: inspect(error, { depth: null, showHidden: true }) };
  };
  const closed = createServer().listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const { port } = closed.address() as AddressInfo;
  closed.close();
  await once(closed, 'close');
  const secured = `${service()}?sslmode=verify-full`;
  for (const [address, why] of [
    [`postgres://rcm_key_service@127.0.0.1:${String(port)}/keys`, 'away'],
    ['postgres://rcm_key_service@nowhere.invalid:6432/keys', 'away'],
    [`${secured}&sslrootcert=${missing}`, 'files'],
    [`${secured}&sslkey=/etc`, 'files'],
    // The server knows no such role, no such database, and no encryption.
    [service().replace('rcm_key_service', 'nobody'), 'refused'],
    [`${service()}_not`, 'unknown'],
    [secured, 'unknown'],
  ] as const) {
    const told = await heard(address);
    assert.equal(told.why, why, address);
    for (const part of ['nowhere', 'ENO', 'ECONN', '127.0.0.1', 'nobody', '_not']) {
      assert.ok(!told.said.includes(part), told.said);
    }
  }
  // An answer that does not come.
  assert.equal((await heard(`${service()}_not`, { waitForConnection: 1 })).why, 'unknown');

  const store = keyStore({
    database: opened(t, {
      connectionString: `postgres://rcm_key_service@127.0.0.1:${String(port)}/keys`,
    }),
    root: { keys: () => undefined, newest: 1 },
  });
  assert.deepEqual(await store.platformHashKeys(), {
    ok: false,
    reason: 'unavailable',
    why: 'away',
  });
});

test('key store: a connection that is lost ends its transaction and nothing else [ADR-021]', async (t) => {
  const database = opened(t, { connections: 1 });
  const lost = database.transaction(async (query) => {
    await query(add, [firm('04'), 1]);
    const [row] = await query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    server.sql(keys, `SELECT pg_terminate_backend(${String(row?.pid)})`);
    await query(add, [firm('04'), 2]);
  });
  assert.match(await endOf(lost), /^(?:57P01|no code)$/);
  assert.equal(count(firm('04')), '0');
  await database.transaction((query) => query(add, [firm('04'), 1]));
  assert.equal(count(firm('04')), '1');

  // Ended while the work does something else, and no statement is on the way.
  const quiet = database.transaction(async (query) => {
    const [row] = await query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await as(server.url(keys), async ({ query: ask }) => {
      await ask('SELECT pg_terminate_backend($1)', [row?.pid]);
      const gone = async (): Promise<boolean> =>
        (await ask('SELECT FROM pg_stat_activity WHERE pid = $1', [row?.pid])).rowCount === 0;
      const deadline = Date.now() + 20_000;
      while (!(await gone())) assert.ok(Date.now() < deadline, 'the connection did not end');
    });
    await query(add, [firm('04'), 3]);
  });
  assert.match(await endOf(quiet), /^(?:57P01|no code)$/);
  assert.equal(count(firm('04')), '1');

  // Ended while nobody has it: the next transaction has another one, and the process lives.
  const idle = opened(t, { connections: 1 });
  const pid = async (): Promise<number> => {
    const [row] = await idle.transaction((query) =>
      query<{ pid: number }>('SELECT pg_backend_pid() AS pid'),
    );
    return row?.pid ?? 0;
  };
  const first = await pid();
  server.sql(keys, `SELECT pg_terminate_backend(${String(first)}, 20000)`);
  // What the connection said at its end was sent before this is asked for, so it is heard
  // before this is answered, while the connection is nobody's.
  await as(server.url(keys), async ({ query }) => {
    for (let round = 0; round < 10; round += 1) await query('SELECT 1');
  });
  const deadline = Date.now() + 20_000;
  let next = 0;
  while (next === 0) {
    // Until the pool has heard of it, it gives the connection that is gone.
    next = await pid().catch(() => 0);
    assert.ok(Date.now() < deadline, 'no other connection was made');
  }
  assert.notEqual(next, first);

  const ended = opened(t);
  await ended.end();
  await ended.end();
  assert.equal(await endOf(ended.transaction((query) => query('SELECT 1'))), 'no code');
});
