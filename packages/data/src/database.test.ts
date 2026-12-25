import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { inspect } from 'node:util';
import { startServer, type Pooler } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import { Client } from 'pg';
import { DatabaseError, mapped } from './errors.ts';
import { openDatabase, type Database, type Lockable, type Transaction } from './index.ts';

const server = startServer();
let name: string;
let pooler: Pooler;
/** Every database this file opened, to close them at the end. */
const opened: Database[] = [];
after(async () => {
  await Promise.all(opened.map((database) => database.end()));
  server.stop();
});

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const firmA = uuid('0a');
const firmB = uuid('0b');
const [a1, a2, b1] = [uuid('a1'), uuid('a2'), uuid('b1')];
const people = {
  adminA: { account: uuid('c1'), firm: firmA, session: uuid('e1') },
  billerA: { account: uuid('c2'), firm: firmA, session: uuid('e2') },
  adminB: { account: uuid('d1'), firm: firmB, session: uuid('e3') },
} as const;
type Person = keyof typeof people;
const [note1, note2, item1, item2] = [uuid('f1'), uuid('f2'), uuid('f3'), uuid('f4')];

/** A token as sign-in will make one: 43 characters. Invented here, from a name. */
const tokenOf = (who: string): string =>
  createHash('sha256').update(`an invented session of ${who}`).digest('base64url');
const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');

/** Two firms, their people and sessions; and two tables the application may write and lock. */
const fixture = `
INSERT INTO identity.firm (id, state, restricted_administration)
VALUES ('${firmA}', 'active', false), ('${firmB}', 'active', false);
INSERT INTO identity.practice (id, firm_id, state)
VALUES ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'), ('${b1}', '${firmB}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state) VALUES
${Object.values(people)
  .map(({ account, firm }) => `('${account}', '${firm}', 'firm_user', 'active')`)
  .join(', ')};
INSERT INTO identity.permission_key (name, permission_group) VALUES ('claim.read', 'read');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
VALUES ('claim.read', 'invented', 'read', 'C3', 'yes', 'firm', false, 'r1', 'in_force');
INSERT INTO identity.role_key (code, side) VALUES ('biller', 'firm');
INSERT INTO identity.role (code, name, version, release, state)
VALUES ('biller', 'biller', 1, 'r1', 'in_force');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, 'assigned', false FROM identity.role r, identity.permission p;
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state) VALUES
  ('${firmA}', '${people.billerA.account}', 'firm_user', 'biller', 'firm', 'in_force');
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
  ('${firmA}', '${people.adminA.account}', true, NULL, 'in_force'),
  ('${firmA}', '${people.billerA.account}', false, '${a1}', 'in_force'),
  ('${firmB}', '${people.adminB.account}', true, NULL, 'in_force');
INSERT INTO identity.session
  (id, firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
VALUES
${Object.entries(people)
  .map(
    ([who, { account, firm, session }]) =>
      `('${session}', '${firm}', '${account}', decode('${hashOf(tokenOf(who))}', 'hex'),
        clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`,
  )
  .join(', ')};

CREATE SCHEMA sample;
GRANT USAGE ON SCHEMA sample TO rcm_application;
CREATE TABLE sample.note (
  id uuid PRIMARY KEY,
  firm_id uuid NOT NULL,
  body text NOT NULL CHECK (body <> ''),
  UNIQUE (firm_id, body)
);
CREATE TABLE sample.item (id uuid PRIMARY KEY, firm_id uuid NOT NULL);
GRANT SELECT, INSERT, UPDATE ON sample.note, sample.item TO rcm_application;
INSERT INTO sample.note (id, firm_id, body)
VALUES ('${note1}', '${firmA}', 'first'), ('${note2}', '${firmA}', 'second');
INSERT INTO sample.item (id, firm_id) VALUES ('${item1}', '${firmA}'), ('${item2}', '${firmA}');
`;

/** The declarations of the product, and the two test tables in places of the lock order. */
const declared: Lockable[] = [
  ...tables,
  { name: 'sample.note', lockPlace: { place: 3, within: 0 } },
  { name: 'sample.item', lockPlace: { place: 5, within: 0 } },
];

/** The pooler gives the application this many server connections in this file. */
const serverConnections = 2;

let db: Database;
function database(connections: number, checkLockOrder?: boolean): Database {
  const made = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables: declared,
    connections,
    ...(checkLockOrder === undefined ? {} : { checkLockOrder }),
  });
  opened.push(made);
  return made;
}
before(async () => {
  name = await productDatabase(server);
  server.sql(name, fixture);
  pooler = await productPooler(server, (login) =>
    login.name === 'rcm_application' ? { ...login, connections: serverConnections } : login,
  );
  db = database(serverConnections);
});

const count = (statement: string): number => Number(server.sql(name, statement));
const notes = (body: string): number =>
  count(`SELECT count(*) FROM sample.note WHERE body = '${body}'`);
const ids = async (tx: Transaction, table: string): Promise<string[]> =>
  (await tx.query<{ id: string }>(`SELECT id::text AS id FROM ${table} ORDER BY 1`)).map(
    ({ id }) => id,
  );
const firmOf = async (tx: Transaction): Promise<string | null> =>
  (await tx.query<{ firm: string | null }>('SELECT platform.scope_firm()::text AS firm'))[0]
    ?.firm ?? null;
const add = (tx: Transaction, body: string): Promise<unknown[]> =>
  tx.query('INSERT INTO sample.note (id, firm_id, body) VALUES (pg_catalog.uuidv7(), $1, $2)', [
    tx.principal.firmId,
    body,
  ]);
/** The value of an opening that must have opened. */
async function inside<T>(who: Person, work: (tx: Transaction) => Promise<T>, on = db): Promise<T> {
  const answer = await on.inScope(tokenOf(who), work);
  assert.ok(answer.opened, `${who} did not open`);
  return answer.value;
}
/** The error a promise is refused with. */
async function refused(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail('it was not refused');
}
const seen = (error: unknown): string =>
  error instanceof DatabaseError
    ? `${error.kind} ${String(error.code)}`
    : `not of the database: ${String(error)}`;

test('inScope: the work runs under the scope of its token, and what it wrote is kept [SR-P2-024]', async () => {
  const answer = await db.inScope(tokenOf('billerA'), async (tx) => {
    const { lastAuthenticatedAt, ...principal } = tx.principal;
    assert.deepEqual(principal, {
      sessionId: people.billerA.session,
      accountId: people.billerA.account,
      firmId: firmA,
      firmState: 'active',
      restrictedAdministration: false,
      everyPractice: false,
      practices: [a1],
      permissions: [{ name: 'claim.read', mark: 'assigned' }],
      abroadFirm: false,
      abroadPractices: [],
    });
    assert.ok(Date.now() - lastAuthenticatedAt.getTime() < 15 * 60_000);
    assert.equal(await firmOf(tx), firmA);
    assert.deepEqual(await ids(tx, 'identity.practice'), [a1]);
    assert.deepEqual(
      await tx.query('SELECT $1::int + $2::int AS sum, $3::text AS said', [2, 3, "it's"]),
      [{ sum: 5, said: "it's" }],
    );
    await add(tx, 'kept');
    assert.equal(notes('kept'), 0, 'nothing is seen outside before the end');
    return 'done';
  });
  assert.deepEqual(answer, { opened: true, value: 'done' });
  assert.equal(notes('kept'), 1);

  // A throw of the work: its own error is thrown on, and nothing it wrote stays.
  const stop = new Error('the work stops');
  assert.equal(
    await refused(
      db.inScope(tokenOf('adminA'), async (tx) => {
        await add(tx, 'not kept');
        throw stop;
      }),
    ),
    stop,
  );
  assert.equal(notes('not kept'), 0);
});

test('inScope: the level of its transaction is stated, whatever the default of the connection [ADR-002]', async () => {
  // The opener refuses every level but one. A default of the role or of the database is
  // not relied on for it.
  const other = await productDatabase(server);
  server.sql(
    other,
    `${fixture}
     ALTER ROLE rcm_application IN DATABASE ${other} SET default_transaction_isolation = 'serializable';`,
  );
  const elsewhere = openDatabase({
    connectionString: pooler.url(other, 'rcm_application'),
    tables: declared,
    connections: 1,
  });
  opened.push(elsewhere);
  const answer = await elsewhere.inScope(tokenOf('adminA'), async (tx) => [
    await firmOf(tx),
    (
      await tx.query<{ level: string }>(`SELECT current_setting('transaction_isolation') AS level`)
    )[0]?.level,
    (
      await tx.query<{ level: string }>(
        `SELECT current_setting('default_transaction_isolation') AS level`,
      )
    )[0]?.level,
  ]);
  assert.deepEqual(answer, { opened: true, value: [firmA, 'read committed', 'serializable'] });
});

test('inScope: a token that opens nothing runs no work and leaves no transaction open [SR-P2-024]', async () => {
  let ran = 0;
  for (const token of [tokenOf('nobody'), '', 'not a token', hashOf(tokenOf('adminA'))]) {
    assert.deepEqual(
      await db.inScope(token, () => {
        ran += 1;
        return Promise.resolve('ran');
      }),
      { opened: false },
    );
  }
  assert.equal(ran, 0);
  assert.equal(
    count(
      `SELECT count(*) FROM pg_stat_activity
        WHERE usename = 'rcm_application' AND state LIKE 'idle in transaction%'`,
    ),
    0,
  );
});

test('inScope: a reused connection starts with no scope [SR-P2-006]', async () => {
  // One connection on this side: every transaction of this test is served by one server
  // connection, which the pooler gave back in between.
  const one = database(1);
  const visit = (who: Person): Promise<{ pid: number; firms: string[] }> =>
    inside(
      who,
      async (tx) => ({
        pid: (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))[0]?.pid ?? 0,
        firms: await ids(tx, 'identity.firm'),
      }),
      one,
    );
  const logins = (): number => (pooler.log().match(/login attempt/g) ?? []).length;
  const first = await visit('adminA');
  const before = logins();
  const second = await visit('adminB');
  const third = await visit('billerA');
  // A connection whose transaction ended well is kept for the next one, not made anew.
  assert.equal(logins(), before);
  assert.deepEqual([first.firms, second.firms, third.firms], [[firmA], [firmB], [firmA]]);
  assert.deepEqual([second.pid, third.pid], [first.pid, first.pid]);
  assert.deepEqual(await one.inScope(tokenOf('nobody'), () => Promise.resolve(1)), {
    opened: false,
  });

  // Whoever gets that server connection next, without an opener: no scope and no row.
  const client = new Client({ connectionString: pooler.url(name, 'rcm_application') });
  await client.connect();
  try {
    const ask = async (text: string): Promise<Record<string, unknown>[]> =>
      (await client.query({ text, queryMode: 'extended' } as { text: string })).rows as Record<
        string,
        unknown
      >[];
    await ask('BEGIN');
    assert.deepEqual(
      await ask(
        `SELECT pg_backend_pid() AS pid, platform.scope_firm() AS firm, platform.scope_account() AS account,
                (SELECT count(*)::int FROM identity.firm) AS firms,
                (SELECT count(*)::int FROM identity.practice) AS practices`,
      ),
      [{ pid: first.pid, firm: null, account: null, firms: 0, practices: 0 }],
    );
    await ask('ROLLBACK');
  } finally {
    await client.end();
  }
});

test('inScope: two firms at once through the pooler see their own rows only [SR-P2-025]', async () => {
  const many = database(4);
  const expected: Record<Person, { firm: string; practices: string[] }> = {
    adminA: { firm: firmA, practices: [a1, a2] },
    billerA: { firm: firmA, practices: [a1] },
    adminB: { firm: firmB, practices: [b1] },
  };
  const order = Object.keys(expected) as Person[];
  const visits = Array.from({ length: 30 }, (_, index) => order[index % order.length] ?? 'adminA');
  const answers = await Promise.all(
    visits.map((who) =>
      inside(
        who,
        async (tx) => {
          const before = await ids(tx, 'identity.practice');
          // Long enough for the others to take a turn on the same server connections.
          await tx.query('SELECT pg_sleep(0.01)');
          return {
            who,
            account: tx.principal.accountId,
            firm: await firmOf(tx),
            firms: await ids(tx, 'identity.firm'),
            before,
            after: await ids(tx, 'identity.practice'),
            accounts: await ids(tx, 'identity.account'),
          };
        },
        many,
      ),
    ),
  );
  for (const answer of answers) {
    const { firm, practices } = expected[answer.who];
    assert.deepEqual(answer, {
      who: answer.who,
      account: people[answer.who].account,
      firm,
      firms: [firm],
      before: practices,
      after: practices,
      accounts: [people[answer.who].account],
    });
  }
  assert.equal(answers.length, 30);
});

test('inScope: a second opening inside the work is refused, and the first scope stands [ADR-002]', async () => {
  const again = (tx: Transaction, who: Person): Promise<unknown[]> =>
    tx.query('SELECT * FROM platform.scope_begin($1)', [tokenOf(who)]);
  await inside('adminA', async (tx) => {
    for (const who of ['adminB', 'adminA'] as const) {
      assert.equal(seen(await refused(tx.attempt(() => again(tx, who)))), 'defect 25001');
    }
    assert.equal(await firmOf(tx), firmA);
    assert.deepEqual(await ids(tx, 'identity.firm'), [firmA]);
  });
  // Outside an attempt it fails the transaction as a whole.
  const error = await refused(
    db.inScope(tokenOf('adminA'), async (tx) => {
      await add(tx, 'before a second opening');
      await again(tx, 'adminB');
    }),
  );
  assert.equal(seen(error), 'defect 25001');
  assert.equal(notes('before a second opening'), 0);
});

test('inScope: the handle refuses transaction and session statements [ADR-041]', async () => {
  const words = [
    'BEGIN',
    'START TRANSACTION',
    'COMMIT',
    'END',
    'ROLLBACK',
    'ROLLBACK TO SAVEPOINT attempt_0',
    'ABORT',
    'SAVEPOINT mine',
    'RELEASE SAVEPOINT attempt_0',
    'PREPARE TRANSACTION $$x$$',
    'PREPARE q AS SELECT 1',
    'EXECUTE q',
    'DEALLOCATE ALL',
    `SET search_path = public`,
    `SET LOCAL statement_timeout = 0`,
    `SET ROLE rcm_owner_scope`,
    'RESET ALL',
    'DISCARD ALL',
    'LISTEN news',
    'UNLISTEN *',
    `NOTIFY news, 'x'`,
    'DECLARE c CURSOR WITH HOLD FOR SELECT 1',
    'FETCH ALL FROM c',
    'MOVE c',
    'CLOSE ALL',
    'LOCK TABLE sample.note',
    'COPY sample.note TO STDOUT',
    'DO $$ BEGIN PERFORM 1; END $$',
    'CALL something()',
    'VACUUM',
    'CHECKPOINT',
    `LOAD 'auto_explain'`,
  ];
  const dressed = (statement: string): string[] => [
    statement,
    statement.toLowerCase(),
    `  \n\t${statement}`,
    `-- a remark\n${statement}`,
    `/* a remark */ ${statement}`,
    `/* one /* inside */ another */\n-- and a line\n ${statement.toLowerCase()}`,
  ];
  await inside('adminA', async (tx) => {
    for (const bare of words) {
      const word = /^[A-Z]+/.exec(bare)?.[0] ?? '?';
      for (const statement of dressed(bare)) {
        const error = await refused(tx.query(statement));
        assert.ok(error instanceof Error && !(error instanceof DatabaseError), statement);
        assert.match(error.message, new RegExp(`may not begin with ${word}$`), statement);
      }
    }
    for (const statement of [
      `SELECT set_config('rcm.scope_head', 'ff', true)`,
      `SELECT pg_catalog.SET_CONFIG('search_path', 'public', false)`,
      `SELECT pg_advisory_lock(1)`,
      `WITH held AS (SELECT pg_try_advisory_xact_lock(1)) SELECT * FROM held`,
    ]) {
      const error = await refused(tx.query(statement));
      assert.ok(error instanceof Error && !(error instanceof DatabaseError), statement);
      assert.match(error.message, /may not hold (?:set_config|pg_(?:try_)?advisory)$/, statement);
    }
    // Nothing of it was sent: the transaction goes on, and its scope stands.
    assert.equal(await firmOf(tx), firmA);
    // What only looks like one of them is a statement like any other.
    assert.deepEqual(
      await tx.query(
        `/* COMMIT */ -- SET\n WITH begin AS (SELECT 'COMMIT; SET x' AS said) SELECT said FROM begin`,
      ),
      [{ said: 'COMMIT; SET x' }],
    );
    assert.deepEqual(await tx.query(`(SELECT 1 AS one)`), [{ one: 1 }]);
    assert.deepEqual(await tx.query(`SELECT 2 AS settled, 3 AS committed`), [
      { settled: 2, committed: 3 },
    ]);
    await add(tx, 'after the refusals');
  });
  assert.equal(notes('after the refusals'), 1);
});

test('inScope: a statement that failed and was swallowed is never reported as kept [ADR-041]', async () => {
  let later: unknown;
  const error = await refused(
    db.inScope(tokenOf('adminA'), async (tx) => {
      await add(tx, 'before a failure');
      await tx.query('SELECT 1 / 0').catch(() => undefined);
      // The server would refuse every further statement: the handle does, and says so.
      later = await refused(tx.query('SELECT 1'));
      return 'all is well';
    }),
  );
  assert.equal(seen(later), 'defect 25P02');
  assert.equal(seen(error), 'defect null', 'a commit that was answered with a rollback');
  assert.equal(notes('before a failure'), 0);

  // Inside an attempt the failure is undone, and the transaction is kept.
  await inside('adminA', async (tx) => {
    await add(tx, 'beside an attempt');
    assert.equal(
      seen(
        await refused(
          tx.attempt(async () => {
            await add(tx, 'inside a failed attempt');
            await tx.query('SELECT 1 / 0');
          }),
        ),
      ),
      'defect 22012',
    );
    assert.equal(
      await tx.attempt(async () => {
        await add(tx, 'inside an attempt');
        // One inside another: the inner one fails alone.
        await refused(
          tx.attempt(async () => {
            await add(tx, 'inside an inner attempt');
            throw new Error('the inner work stops');
          }),
        );
        return 'tried';
      }),
      'tried',
    );
    // A failure the attempt swallowed fails the attempt all the same.
    assert.equal(
      seen(
        await refused(
          tx.attempt(async () => {
            await add(tx, 'inside a swallowing attempt');
            await tx.query('SELECT 1 / 0').catch(() => undefined);
          }),
        ),
      ),
      'defect 25P02',
    );
  });
  assert.deepEqual(
    [
      'beside an attempt',
      'inside a failed attempt',
      'inside an attempt',
      'inside an inner attempt',
      'inside a swallowing attempt',
    ].map(notes),
    [1, 0, 1, 0, 0],
  );
});

test('inScope: an error of the database leaves as a kind and a code only [ADR-041]', async () => {
  const value = 'a value of a row 4471';
  await inside('adminA', (tx) => add(tx, value));
  const error = await refused(inside('adminA', (tx) => add(tx, value)));
  assert.ok(error instanceof DatabaseError);
  assert.deepEqual(
    { kind: error.kind, code: error.code, constraint: error.constraint, message: error.message },
    {
      kind: 'unique',
      code: '23505',
      constraint: 'note_firm_id_body_key',
      message: 'database error: unique',
    },
  );
  // However it is printed: nothing of the row, of the statement, or of the driver's error.
  assert.deepEqual(Object.getOwnPropertyNames(error).sort(), [
    'code',
    'constraint',
    'kind',
    'message',
    'name',
    'stack',
  ]);
  const printed = [
    String(error),
    JSON.stringify(error),
    inspect(error, { depth: 9, showHidden: true }),
    error.stack ?? '',
  ].join('\n');
  for (const leak of ['4471', 'duplicate', 'Key (', 'INSERT', firmA, 'detail', 'pg-protocol']) {
    assert.ok(!printed.includes(leak), `${leak} in: ${printed}`);
  }
  assert.equal(error.cause, undefined);

  const kindOf = async (statement: string, values: unknown[] = []): Promise<string> =>
    seen(await refused(inside('adminA', (tx) => tx.query(statement, values))));
  assert.equal(
    await kindOf('INSERT INTO sample.note (id, firm_id, body) VALUES ($1, $2, $3)', [
      note2,
      firmA,
      '',
    ]),
    'check 23514',
  );
  assert.equal(
    await kindOf('INSERT INTO sample.note (id, firm_id) VALUES ($1, $2)', [uuid('f9'), firmA]),
    'check 23502',
  );
  assert.equal(await kindOf('SELECT id FROM identity.session'), 'denied 42501');
  assert.equal(await kindOf('SELECT no_such_column FROM sample.note'), 'defect 42703');
  assert.equal(await kindOf('SELECT $1::uuid', ['not an id']), 'defect 22P02');

  // The table of kinds, by the codes a statement of this test cannot bring about.
  const of = (thrown: object, withoutSign?: 'busy'): string => seen(mapped(thrown, withoutSign));
  assert.deepEqual(
    [
      of({ code: '53300' }),
      of({ code: '57014' }),
      of({ code: '25P03' }),
      of({ code: '25P04' }),
      of({ code: '55P03' }),
      of({ code: '40P01' }),
      of({ code: '40001' }),
      of({ code: '23503', constraint: 'note_firm_id_fkey' }),
      of({ code: '57P01' }),
      of({ code: '08006' }),
      of({ code: '08P01', message: 'query_wait_timeout' }),
      of({ code: '08P01', message: 'something else of the protocol' }),
      of({ code: 'ECONNRESET' }),
      of(new Error('Connection terminated unexpectedly')),
      of(new Error('timeout exceeded when trying to connect'), 'busy'),
      of(new TypeError('anything else')),
      of({ code: 'XX000' }),
      of({ code: '99999' }),
    ],
    [
      'busy 53300',
      'timeout 57014',
      'timeout 25P03',
      'timeout 25P04',
      'lock_timeout 55P03',
      'deadlock 40P01',
      'serialization 40001',
      'reference 23503',
      'gone 57P01',
      'gone 08006',
      'busy 08P01',
      'gone 08P01',
      'gone null',
      'gone null',
      'busy null',
      'defect null',
      'defect XX000',
      'defect 99999',
    ],
  );
  // A name that is not a plain name of ours is not passed on.
  assert.equal(mapped({ code: '23505', constraint: 'Key (x)=(4471)' }).constraint, null);
  assert.equal(mapped({ code: '23505', constraint: 'note_pkey' }).constraint, 'note_pkey');
  const own = new DatabaseError('busy');
  assert.equal(mapped(own), own);
});

test('inScope: locks follow the order, and a failed attempt gives its locks back [ADR-055]', async () => {
  /** Whether another transaction is kept from a row: it asks without waiting. */
  const held = (table: string, id: string): boolean =>
    (() => {
      try {
        return server.sql(name, `SELECT id FROM ${table} WHERE id = '${id}' FOR UPDATE NOWAIT`);
      } catch (error) {
        return String(error);
      }
    })().includes('could not obtain lock');
  const item = (ids: string[]): { table: string; ids: string[] }[] => [
    { table: 'sample.item', ids },
  ];
  const note = (ids: string[], mode?: 'share'): { table: string; ids: string[] }[] => [
    { table: 'sample.note', ids, ...(mode ? { mode } : {}) },
  ];

  await inside('adminA', async (tx) => {
    assert.deepEqual(await tx.takeLocks(item([item1])), [{ table: 'sample.item', ids: [item1] }]);
    assert.ok(held('sample.item', item1));
    assert.ok(!held('sample.item', item2));
    // Place 3 after place 5: refused before anything is sent.
    const error = await refused(tx.takeLocks(note([note1])));
    assert.ok(error instanceof Error && !(error instanceof DatabaseError));
    assert.match(error.message, /locks are taken in ascending place/);
    assert.ok(!held('sample.note', note1));
  });
  assert.ok(!held('sample.item', item1), 'the end of the transaction gives every lock back');

  // The next transaction has a record of its own.
  await inside('adminA', async (tx) => {
    await tx.takeLocks(note([note1], 'share'));
    const stop = new Error('the attempt stops');
    assert.equal(
      await refused(
        tx.attempt(async () => {
          await tx.takeLocks(item([item1]));
          assert.ok(held('sample.item', item1));
          throw stop;
        }),
      ),
      stop,
    );
    // The lock of the attempt is gone, in the database and in the record: asked again,
    // the row is taken again.
    assert.ok(!held('sample.item', item1));
    // What was held before the attempt still is, in both: a stronger mode is refused.
    assert.ok(held('sample.note', note1));
    assert.match(
      String(await refused(tx.takeLocks(note([note1])))),
      /held shared and asked again in the mode update/,
    );
    // An attempt that ends well keeps its locks and its place in the record.
    assert.deepEqual(await tx.attempt(() => tx.takeLocks(item([item1]))), [
      { table: 'sample.item', ids: [item1] },
    ]);
    assert.ok(held('sample.item', item1));
    assert.match(
      String(await refused(tx.takeLocks(note([note2])))),
      /locks are taken in ascending place/,
    );
  });

  // A program that does not check the order sends what it is asked.
  const unchecked = database(1, false);
  await inside(
    'adminA',
    async (tx) => {
      await tx.takeLocks(item([item2]));
      await tx.takeLocks(note([note2]));
      assert.ok(held('sample.note', note2));
    },
    unchecked,
  );
});

test('inScope: no free connection in two seconds is "busy" [NFR-RES-08]', async () => {
  const one = database(1);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = inside('adminA', () => gate, one);
  const started = Date.now();
  const error = await refused(one.inScope(tokenOf('adminB'), () => Promise.resolve(1)));
  const waited = Date.now() - started;
  release();
  await holder;
  assert.equal(seen(error), 'busy null');
  assert.ok(waited >= 1900 && waited < 4000, `waited ${String(waited)} ms`);
  // The connection that was held serves the next one.
  assert.equal(await inside('adminB', (tx) => firmOf(tx), one), firmB);

  // The pooler's own wait, when every server connection is taken: the same word.
  const wide = database(serverConnections + 1);
  let open = (): void => undefined;
  const door = new Promise<void>((resolve) => {
    open = resolve;
  });
  const holders = Array.from({ length: serverConnections }, () =>
    inside('adminA', () => door, wide),
  );
  // Both hold a server connection before the third asks.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const late = await refused(wide.inScope(tokenOf('adminB'), () => Promise.resolve(1)));
  open();
  await Promise.all(holders);
  assert.equal(seen(late), 'busy 08P01');
  assert.match(pooler.log(), /query_wait_timeout/);
  assert.equal(await inside('adminB', (tx) => firmOf(tx), wide), firmB);
});

test('inScope: the handle is over with its transaction [ADR-041]', async () => {
  let kept: Transaction | undefined;
  await inside('adminA', (tx) => {
    kept = tx;
    return Promise.resolve();
  });
  assert.ok(kept);
  for (const use of [
    kept.query('SELECT 1'),
    kept.takeLocks([{ table: 'sample.note', ids: [note1] }]),
    kept.attempt(() => Promise.resolve(1)),
  ]) {
    const error = await refused(use);
    assert.ok(error instanceof Error && !(error instanceof DatabaseError));
    assert.match(error.message, /the transaction of this handle is over/);
  }
});

test('inScope: every statement goes by the extended protocol, unnamed [ADR-031]', async () => {
  // The pooler of this file refuses the simple protocol and keeps no named statement, and
  // every test above went through it. What is left to show: the package has one place
  // that sends, and that place states the protocol.
  await inside('adminA', (tx) => tx.query('SELECT 1'));
  assert.doesNotMatch(pooler.log(), /PQexec|prepared statement/i);

  const folder = import.meta.dirname;
  const sources = readdirSync(folder)
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .map((file) => [file, readFileSync(join(folder, file), 'utf8')] as const);
  const sending = sources.flatMap(([file, text]) =>
    [...text.matchAll(/\.query\s*[<(]/g)].map(() => file),
  );
  // The lock helper sends through the client it is handed, which is the handle's.
  assert.deepEqual(sending, ['database.ts', 'locks.ts']);
  const whole = sources.map(([, text]) => text).join('\n');
  // Stated where a statement is put together, and nowhere a second time.
  assert.equal((whole.match(/queryMode: 'extended' \}/g) ?? []).length, 1);
  assert.doesNotMatch(whole, /\bname:\s*['"`]/, 'a statement with a name');
  // Nothing of the driver leaves the package: it is imported in one file, and the
  // entry of the package names nothing of it.
  assert.deepEqual(
    sources.filter(([, text]) => text.includes("from 'pg'")).map(([file]) => file),
    ['database.ts'],
  );
  assert.doesNotMatch(readFileSync(join(folder, 'index.ts'), 'utf8'), /'pg'|\bPool/);
});
