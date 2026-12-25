import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { Client, type DatabaseError } from 'pg';
import { lockHelper, lockRecord, type LockClient, type Lockable } from './locks.ts';

/** Test tables in the places of record 055; the last place is the job's own row. */
const declared: Lockable[] = [
  { name: 'sample.job', lockPlace: { place: 8, within: 0 } },
  { name: 'sample.work_item', lockPlace: { place: 3, within: 9 } },
  { name: 'sample.claim', lockPlace: { place: 3, within: 5 } },
  // Inside a place the position decides, not the name.
  { name: 'sample.account', lockPlace: { place: 3, within: 7 } },
  { name: 'sample.firm', lockPlace: { place: 1, within: 0 } },
  { name: 'sample.unranked' },
];
const { takeLocks, order } = lockHelper(declared);

// With letters in it, so that a capital form of an id is another text.
const id = (n: number): string => `0000abcd-0000-7000-8000-${String(n).padStart(12, '0')}`;
const firms = [id(1), id(2)];
const claims = [id(11), id(12), id(13)];
const items = [id(21), id(22)];
const jobs = [id(31)];
const accounts = [id(51)];

const server = startServer();
let database: string;
before(() => {
  database = server.createDatabase();
  const rows = (ids: string[]): string => ids.map((one) => `('${one}')`).join(', ');
  server.sql(
    database,
    `CREATE SCHEMA sample;
     CREATE TABLE sample.firm (id uuid PRIMARY KEY);
     CREATE TABLE sample.claim (id uuid PRIMARY KEY, firm_id uuid REFERENCES sample.firm);
     CREATE TABLE sample.work_item (id uuid PRIMARY KEY);
     CREATE TABLE sample.account (id uuid PRIMARY KEY);
     CREATE TABLE sample.job (id uuid PRIMARY KEY);
     CREATE TABLE sample.unranked (id uuid PRIMARY KEY);
     INSERT INTO sample.firm VALUES ${rows(firms)};
     INSERT INTO sample.claim (id) VALUES ${rows(claims)};
     INSERT INTO sample.work_item VALUES ${rows(items)};
     INSERT INTO sample.account VALUES ${rows(accounts)};
     INSERT INTO sample.job VALUES ${rows(jobs)};
     INSERT INTO sample.unranked VALUES ${rows([id(41)])};`,
  );
});
after(() => {
  server.stop();
});

/** A transaction on a connection of its own, rolled back at the end, with what it sent. */
async function inTransaction(
  work: (client: LockClient, sent: { text: string; values: unknown[] }[]) => Promise<void>,
): Promise<void> {
  const client = new Client({ connectionString: server.url(database) });
  await client.connect();
  const sent: { text: string; values: unknown[] }[] = [];
  const recording: LockClient = {
    query: (config) => {
      sent.push(config);
      return client.query(config);
    },
  };
  try {
    await client.query('BEGIN');
    await work(recording, sent);
  } finally {
    await client.end();
  }
}

/** Whether another transaction gets the row in this mode at once: 'got', or the refusal. */
async function probe(table: string, row: string, clause: string): Promise<string> {
  const client = new Client({ connectionString: server.url(database) });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT id FROM ${table} WHERE id = $1 ${clause} NOWAIT`, [row]);
    return 'got';
  } catch (error) {
    return (error as DatabaseError).code ?? String(error);
  } finally {
    await client.end();
  }
}

const refused = async (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'taken',
    (error: unknown) => (error as Error).message,
  );

test('locks: a request is sorted by place and id and issued one statement a table [ADR-055]', async () => {
  assert.deepEqual(order, [
    'sample.firm',
    'sample.claim',
    'sample.account',
    'sample.work_item',
    'sample.job',
  ]);
  await inTransaction(async (client, sent) => {
    const missing = id(19);
    const locked = await takeLocks(client, [
      { table: 'sample.job', ids: jobs },
      { table: 'sample.account', ids: accounts },
      { table: 'sample.work_item', ids: [items[1] ?? '', items[0] ?? ''] },
      // Out of order, one twice in another case, and one that does not exist.
      {
        table: 'sample.claim',
        ids: [claims[2] ?? '', missing, claims[0] ?? '', claims[2]?.toUpperCase() ?? ''],
      },
      { table: 'sample.firm', ids: [firms[0] ?? ''], mode: 'share' },
    ]);
    assert.deepEqual(sent, [
      {
        text: 'SELECT id FROM sample.firm WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE',
        values: [[firms[0]]],
      },
      {
        text: 'SELECT id FROM sample.claim WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
        values: [[claims[0], claims[2], missing]],
      },
      {
        text: 'SELECT id FROM sample.account WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
        values: [accounts],
      },
      {
        text: 'SELECT id FROM sample.work_item WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
        values: [[items[0], items[1]]],
      },
      {
        text: 'SELECT id FROM sample.job WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
        values: [[jobs[0]]],
      },
    ]);
    // What was found and is now held; a row that does not exist is not in it.
    assert.deepEqual(locked, [
      { table: 'sample.firm', ids: [firms[0]] },
      { table: 'sample.claim', ids: [claims[0], claims[2]] },
      { table: 'sample.account', ids: accounts },
      { table: 'sample.work_item', ids: items },
      { table: 'sample.job', ids: jobs },
    ]);

    // Held against a writer, and not against the check of a foreign key: never FOR UPDATE.
    assert.equal(await probe('sample.claim', claims[0] ?? '', 'FOR NO KEY UPDATE'), '55P03');
    assert.equal(await probe('sample.claim', claims[0] ?? '', 'FOR KEY SHARE'), 'got');
    assert.equal(await probe('sample.claim', claims[1] ?? '', 'FOR NO KEY UPDATE'), 'got');
    // Shared: another reader may share it, a writer may not have it.
    assert.equal(await probe('sample.firm', firms[0] ?? '', 'FOR SHARE'), 'got');
    assert.equal(await probe('sample.firm', firms[0] ?? '', 'FOR NO KEY UPDATE'), '55P03');
  });
});

test('locks: going back, asking stronger and asking after the last place each throw [ADR-055]', async () => {
  await inTransaction(async (client, sent) => {
    const record = lockRecord();
    await takeLocks(
      client,
      [{ table: 'sample.claim', ids: [claims[1] ?? ''], mode: 'share' }],
      record,
    );

    assert.equal(
      await refused(takeLocks(client, [{ table: 'sample.firm', ids: firms }], record)),
      'sample.firm (place 1, position 0) is asked after sample.claim (place 3, position 5): locks are taken in ascending place',
    );
    assert.equal(
      await refused(takeLocks(client, [{ table: 'sample.claim', ids: [claims[0] ?? ''] }], record)),
      'sample.claim is asked a second time for other rows: the rows of one table are taken in one request',
    );
    assert.equal(
      await refused(takeLocks(client, [{ table: 'sample.claim', ids: [claims[1] ?? ''] }], record)),
      `sample.claim ${claims[1] ?? ''} is held shared and asked again in the mode update: ask the strongest mode the first time`,
    );
    // A request that is refused takes nothing, not even its part that was in order.
    assert.equal(
      await refused(
        takeLocks(
          client,
          [
            { table: 'sample.work_item', ids: items },
            { table: 'sample.firm', ids: firms },
          ],
          record,
        ),
      ),
      'sample.firm (place 1, position 0) is asked after sample.claim (place 3, position 5): locks are taken in ascending place',
    );
    assert.equal(sent.length, 1);
    assert.equal(await probe('sample.work_item', items[0] ?? '', 'FOR NO KEY UPDATE'), 'got');

    // A row that is held is not asked for again, in the same mode or a weaker one.
    await takeLocks(
      client,
      [{ table: 'sample.claim', ids: [claims[1] ?? ''], mode: 'share' }],
      record,
    );
    assert.equal(sent.length, 1);

    // Onwards is fine; the job's own row is the last lock of a transaction.
    await takeLocks(client, [{ table: 'sample.work_item', ids: items }], record);
    await takeLocks(client, [{ table: 'sample.job', ids: jobs }], record);
    assert.equal(sent.length, 3);
    await takeLocks(client, [{ table: 'sample.work_item', ids: items, mode: 'share' }], record);
    assert.equal(sent.length, 3);
    assert.equal(
      await refused(takeLocks(client, [{ table: 'sample.job', ids: [id(32)] }], record)),
      'sample.job is asked after the last place: the lock of place 8 is the last of a transaction',
    );
  });

  await inTransaction(async (client, sent) => {
    const record = lockRecord();
    const [first, second] = [claims[0] ?? '', claims[1] ?? ''];
    const held = [{ table: 'sample.claim', ids: [first, second] }];
    assert.deepEqual(
      await takeLocks(client, [{ table: 'sample.claim', ids: [second, first] }], record),
      held,
    );
    // Asked again in the same mode: no statement, and the same answer as without a record,
    // so that "not in the answer" means "does not exist" in a test and in production alike.
    assert.deepEqual(
      await takeLocks(client, [{ table: 'sample.claim', ids: [first, second] }], record),
      held,
    );
    assert.equal(sent.length, 1);
    assert.deepEqual(
      await takeLocks(
        client,
        [
          { table: 'sample.work_item', ids: items },
          { table: 'sample.claim', ids: [first], mode: 'share' },
        ],
        record,
      ),
      [
        { table: 'sample.claim', ids: [first] },
        { table: 'sample.work_item', ids: items },
      ],
    );
    assert.equal(sent.length, 2);
  });

  await inTransaction(async (client, sent) => {
    const record = lockRecord();
    // Going back inside a place is going back.
    await takeLocks(client, [{ table: 'sample.account', ids: accounts }], record);
    assert.equal(
      await refused(takeLocks(client, [{ table: 'sample.claim', ids: claims }], record)),
      'sample.claim (place 3, position 5) is asked after sample.account (place 3, position 7): locks are taken in ascending place',
    );
    // A row that was asked and does not exist is not held, so it cannot be skipped later.
    const missing = id(29);
    assert.deepEqual(
      await takeLocks(client, [{ table: 'sample.work_item', ids: [missing] }], record),
      [{ table: 'sample.work_item', ids: [] }],
    );
    assert.equal(
      await refused(takeLocks(client, [{ table: 'sample.work_item', ids: [missing] }], record)),
      'sample.work_item is asked a second time for other rows: the rows of one table are taken in one request',
    );
    assert.equal(sent.length, 2);
  });

  // Two requests at once on one transaction would each be tested before the other is
  // recorded, so the second is refused until the first has answered.
  await inTransaction(async (client, sent) => {
    const record = lockRecord();
    const both = await Promise.allSettled([
      takeLocks(client, [{ table: 'sample.claim', ids: claims }], record),
      takeLocks(client, [{ table: 'sample.firm', ids: firms }], record),
    ]);
    assert.deepEqual(
      both.map((one) => (one.status === 'rejected' ? (one.reason as Error).message : 'taken')),
      ['taken', 'a request is asked while another is being taken: await each takeLocks'],
    );
    assert.equal(sent.length, 1);
    await takeLocks(client, [{ table: 'sample.work_item', ids: items }], record);
    assert.equal(sent.length, 2);
  });

  // Without a record the helper still sorts each request and refuses nothing of the order:
  // a production transaction takes the lock, so that its state is right after a mistake.
  await inTransaction(async (client, sent) => {
    await takeLocks(client, [{ table: 'sample.claim', ids: claims }]);
    await takeLocks(client, [{ table: 'sample.firm', ids: firms }]);
    assert.equal(sent.length, 2);
  });
});

test('locks: a table without a place cannot be locked [ADR-055]', async () => {
  await inTransaction(async (client, sent) => {
    const cases: [Parameters<typeof takeLocks>[1], string][] = [
      [
        [{ table: 'sample.unranked', ids: [id(41)] }],
        'sample.unranked has no place in the lock order',
      ],
      [
        [{ table: 'sample.nowhere', ids: [id(41)] }],
        'sample.nowhere has no place in the lock order',
      ],
      [
        [
          { table: 'sample.claim', ids: claims },
          { table: 'sample.unranked', ids: [id(41)] },
        ],
        'sample.unranked has no place in the lock order',
      ],
      [
        [{ table: 'sample.claim', ids: [`${claims[0] ?? ''}'); DROP TABLE sample.claim; --`] }],
        'sample.claim: an id is not a uuid',
      ],
      [
        [{ table: 'sample.claim', ids: [`x${claims[0] ?? ''}`] }],
        'sample.claim: an id is not a uuid',
      ],
      [
        [
          { table: 'sample.claim', ids: [claims[0] ?? ''] },
          { table: 'sample.claim', ids: [claims[1] ?? ''], mode: 'share' },
        ],
        'sample.claim is named twice in one request',
      ],
    ];
    for (const [requests, message] of cases) {
      assert.equal(await refused(takeLocks(client, requests, lockRecord())), message);
      assert.equal(await refused(takeLocks(client, requests)), message);
    }
    // No rows asked is no statement.
    assert.deepEqual(await takeLocks(client, [{ table: 'sample.claim', ids: [] }]), []);
    assert.deepEqual(sent, []);
  });
  // A name that is not plain never reaches a statement.
  assert.throws(
    () => lockHelper([{ name: 'sample.claim; DROP TABLE x', lockPlace: { place: 1, within: 0 } }]),
    /is not a table name/,
  );
});

test('locks: opposite requests finish one after the other, without a deadlock [ADR-055]', async () => {
  // Each side stops after its first statement until the other side has sent its first one.
  // Unsorted, each would then hold what the other asks next.
  const gates = [Promise.withResolvers<null>(), Promise.withResolvers<null>()];
  const side = async (mine: number, requests: Parameters<typeof takeLocks>[1]): Promise<string> => {
    const client = new Client({ connectionString: server.url(database) });
    await client.connect();
    let statements = 0;
    const gated: LockClient = {
      query: async (config) => {
        statements += 1;
        if (statements > 1) return client.query(config);
        gates[mine]?.resolve(null);
        const answer = await client.query(config);
        await gates[1 - mine]?.promise;
        return answer;
      },
    };
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await takeLocks(gated, requests);
      await client.query('COMMIT');
      return 'done';
    } catch (error) {
      return (error as DatabaseError).code ?? String(error);
    } finally {
      await client.end();
    }
  };
  const [one, other] = [claims[0] ?? '', claims[1] ?? ''];
  assert.deepEqual(
    await Promise.all([
      side(0, [
        { table: 'sample.claim', ids: [other, one] },
        { table: 'sample.firm', ids: firms },
      ]),
      side(1, [
        { table: 'sample.firm', ids: firms.toReversed() },
        { table: 'sample.claim', ids: [one, other] },
      ]),
    ]),
    ['done', 'done'],
  );
});
