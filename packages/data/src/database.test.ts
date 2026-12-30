import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { connect, createServer, type Socket } from 'node:net';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { inspect } from 'node:util';
import { startServer, type Pooler } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import { Client, type QueryResult } from 'pg';
import { DatabaseError, mapped } from './errors.ts';
import { whyOf } from './database.ts';
import { openDatabase, type Database, type Lockable, type Transaction } from './index.ts';

const server = startServer();
let name: string;
/** A second database of the product, where the role has other settings. */
let strict: string;
let pooler: Pooler;
/** Every database this file opened, to close them at the end. */
const opened: Database[] = [];
/**
 * What the runtime warned of while this file ran: listeners left on a connection, or
 * statements queued on one, would each show here.
 */
const warnings: string[] = [];
process.on('warning', (warning) => void warnings.push(`${warning.name}: ${warning.message}`));
/** Rejections of this file that nobody took. */
const untaken: unknown[] = [];
process.on('unhandledRejection', (reason) => void untaken.push(reason));
const warned = async (): Promise<string[]> => {
  // A warning is told on a later turn of the loop.
  await new Promise((resolve) => setImmediate(resolve));
  return warnings;
};

let isStopped = false;
/** The last test takes the server away itself. */
const stopServer = (): void => {
  if (!isStopped) server.stop();
  isStopped = true;
};
/**
 * A test that hangs is ended by its own time-out, which does not keep the process alive:
 * without this the process would end first, and every later test with it.
 */
const awake = setInterval(() => undefined, 1000);
after(async () => {
  clearInterval(awake);
  await Promise.all(opened.map((database) => database.end()));
  stopServer();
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
INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
VALUES ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', true, 'America/New_York');
INSERT INTO identity.practice (id, firm_id, state)
VALUES ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'), ('${b1}', '${firmB}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state) VALUES
${Object.values(people)
  .map(({ account, firm }) => `('${account}', '${firm}', 'firm_user', 'active')`)
  .join(', ')};
INSERT INTO identity.permission_key (name, permission_group)
VALUES ('claim.read', 'read'), ('claim.work', 'work');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
VALUES ('claim.read', 'invented', 'read', 'C3', 'yes', 'firm', false, 'r1', 'in_force'),
       ('claim.work', 'invented', 'work', 'C3', 'yes', 'firm', false, 'r1', 'in_force');
INSERT INTO identity.role_key (code, side) VALUES ('biller', 'firm');
INSERT INTO identity.role (code, name, version, release, state)
VALUES ('biller', 'biller', 1, 'r1', 'in_force');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, CASE p.name WHEN 'claim.read' THEN 'firm' ELSE 'assigned' END, false
  FROM identity.role r, identity.permission p;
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
CREATE TABLE sample.item (
  id uuid PRIMARY KEY,
  firm_id uuid NOT NULL,
  -- Looked at when the transaction ends, so that a commit can be refused.
  note_id uuid REFERENCES sample.note (id) DEFERRABLE INITIALLY DEFERRED
);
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
function database(
  connections: number,
  checkLockOrder?: boolean,
  of = name,
  workLimit?: number,
): Database {
  const made = openDatabase({
    connectionString: pooler.url(of, 'rcm_application'),
    tables: declared,
    connections,
    ...(workLimit === undefined ? {} : { workLimit }),
    ...(checkLockOrder === undefined ? {} : { checkLockOrder }),
  });
  opened.push(made);
  return made;
}
before(async () => {
  name = await productDatabase(server);
  strict = await productDatabase(server);
  server.sql(
    strict,
    `${fixture}
     ALTER ROLE rcm_application IN DATABASE ${strict} SET default_transaction_isolation = 'serializable';
     ALTER ROLE rcm_application IN DATABASE ${strict} SET idle_in_transaction_session_timeout = '500ms';`,
  );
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
/** What a work is told when it ended before all it began had ended. */
const early = /the work ended while/;

const seen = (error: unknown): string =>
  error instanceof DatabaseError
    ? `${error.kind} ${String(error.code)}`
    : `not of the database: ${String(error)}`;

test('inScope: the work runs under the scope of its token, and what it wrote is kept [SR-P2-024]', async () => {
  const answer = await db.inScope(tokenOf('billerA'), async (tx) => {
    const { lastAuthenticatedAt, permissions, ...principal } = tx.principal;
    assert.deepEqual(
      permissions.toSorted((one, other) => one.name.localeCompare(other.name)),
      [
        { name: 'claim.read', mark: 'firm' },
        { name: 'claim.work', mark: 'assigned' },
      ],
    );
    assert.deepEqual(principal, {
      sessionId: people.billerA.session,
      accountId: people.billerA.account,
      firmId: firmA,
      firmState: 'active',
      restrictedAdministration: false,
      everyPractice: false,
      practices: [a1],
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
  assert.deepEqual(
    await inside('adminB', (tx) =>
      Promise.resolve([tx.principal.restrictedAdministration, tx.principal.everyPractice]),
    ),
    [true, true],
  );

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
  const elsewhere = database(1, undefined, strict);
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
  // Four at once, as many as this side holds connections: nobody waits for one of them,
  // and all wait their turn at the pooler's two.
  const visit = (who: Person): Promise<Record<string, unknown> & { who: Person }> =>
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
    );
  const answers: Awaited<ReturnType<typeof visit>>[] = [];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let who = visits.pop(); who !== undefined; who = visits.pop()) {
        answers.push(await visit(who));
      }
    }),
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
      assert.equal(seen(await refused(tx.attempt((inner) => again(inner, who)))), 'defect 25001');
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

test('inScope: the handle sends statements that read or write rows, and no other [ADR-041]', async () => {
  const words = [
    'BEGIN',
    'START TRANSACTION',
    'COMMIT',
    'END',
    'ROLLBACK',
    'ROLLBACK TO SAVEPOINT attempt',
    'ABORT',
    'SAVEPOINT mine',
    'RELEASE SAVEPOINT attempt',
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
    // A role may change its own settings, for every later connection of every firm.
    'ALTER ROLE rcm_application SET statement_timeout = 0',
    'ALTER ROLE rcm_application PASSWORD NULL',
    'ANALYZE',
    'GRANT SELECT ON sample.note TO PUBLIC',
    'CREATE TEMP TABLE held (id int)',
    'DROP TABLE sample.note',
    'TRUNCATE sample.note',
    'EXPLAIN ANALYZE DELETE FROM sample.note',
    'SHOW statement_timeout',
    'TABLE sample.note',
    'REINDEX TABLE sample.note',
    'COMMENT ON TABLE sample.note IS NULL',
  ];
  const dressed = (statement: string): string[] => [
    statement,
    statement.toLowerCase(),
    `  \n\t${statement}`,
    `-- a remark\n${statement}`,
    `/* a remark */ ${statement}`,
    `/* one /* inside */ another */\n-- and a line\n ${statement.toLowerCase()}`,
    // The server drops an empty statement, and ends a remark at either end of a line.
    `;${statement}`,
    ` ; ${statement}`,
    `-- a remark\r${statement}`,
    `(${statement})`,
  ];
  // Nothing to send, or nothing that begins as a statement does: an empty statement
  // before a good one is refused with the rest.
  const nothing = ['', '  \n', '-- only a remark', '/* never closed', ';', '$1', '42', '()'].concat(
    ';SELECT 1 AS one',
    '( ; SELECT 1 AS one)',
  );
  await inside('adminA', async (tx) => {
    for (const statement of [...words.flatMap(dressed), ...nothing]) {
      const error = await refused(tx.query(statement));
      assert.ok(error instanceof Error && !(error instanceof DatabaseError), statement);
      assert.equal(
        error.message,
        'a statement of the work begins with SELECT, INSERT, UPDATE, DELETE, MERGE, WITH or VALUES',
        statement,
      );
    }
    for (const statement of [
      `SELECT set_config('rcm.scope_head', 'ff', true)`,
      `SELECT pg_catalog.SET_CONFIG('search_path', 'public', false)`,
      `SELECT pg_advisory_lock(1)`,
      `WITH held AS (SELECT pg_try_advisory_xact_lock(1)) SELECT * FROM held`,
      `SELECT platform.audit_append('note.add', 'done')`,
      `SELECT * FROM "platform" . "audit_append"('note.add', 'done')`,
      `WITH said AS (SELECT Audit_Append('note.add', 'done')) SELECT * FROM said`,
      // A name in escapes, and a text that is run as a statement.
      String.raw`SELECT platform.U&"audit\005fappend"('note.add', 'done')`,
      String.raw`SELECT u&"\0073et_config"('rcm.scope_head', 'ff', true)`,
      String.raw`SELECT U&'\005f' AS said`,
      String.raw`SELECT query_to_xml(U&'SELECT set\005fconfig(1)', true, true, '')`,
      `SELECT query_to_xml('SELECT platform.audit_' || 'append(''note.add'', ''done'')', true, true, '')`,
      `SELECT pg_catalog.Query_To_Xml_And_XmlSchema('SELECT 1', true, true, '')`,
      `SELECT query_to_xmlschema('SELECT 1', true, true, '')`,
      `SELECT CURSOR_TO_XML('one', 1, true, true, '')`,
      `SELECT table_to_xml('identity.firm', true, true, '')`,
      `SELECT schema_to_xml('identity', true, true, '')`,
      `SELECT database_to_xml(true, true, '')`,
      `SELECT * FROM ts_stat('SELECT platform.audit_' || 'append(''note.add'', ''done'')')`,
      `SELECT * FROM "pg_catalog" . "ts_stat"('SELECT 1', 'a')`,
      `WITH said AS (SELECT * FROM Ts_Stat('SELECT 1')) SELECT * FROM said`,
      `SELECT ts_rewrite('a'::tsquery, 'SELECT platform.audit_' || 'append(''note.add'', ''done'')')`,
      `SELECT "pg_catalog" . "ts_rewrite"('a'::tsquery, 'SELECT 1')`,
    ]) {
      const error = await refused(tx.query(statement));
      assert.ok(error instanceof Error && !(error instanceof DatabaseError), statement);
      assert.match(
        error.message,
        /may not hold (?:set_config|pg_(?:try_)?advisory|(?:platform\.)?audit_append|_to_xml|ts_stat|ts_rewrite|u&["'])$/,
        statement,
      );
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
    assert.deepEqual(
      await tx.query(
        `SELECT note_xml, 'U&' AS mark, 6 AS menu, menu&3 AS bits, menu&"three" AS more
           FROM (VALUES ('<a/>', 6, 3)) AS sample (note_xml, menu, "three")`,
      ),
      [{ note_xml: '<a/>', mark: 'U&', menu: 6, bits: 2, more: 2 }],
    );
    // Each word that is sent, in the forms a statement comes in.
    for (const statement of [
      'SELECT 1 AS one',
      'select 1 as one',
      '  \n\t(SELECT 1 AS one)',
      '( ( SELECT 1 AS one ) )',
      '/* one /*/ inside */ another */ SELECT 1 AS one',
      '-- a remark\rSELECT 1 AS one',
      '-- a remark\r\nSELECT 1 AS one',
      'SELECT 1 AS one -- and a remark with no end of line',
      'VALUES (1)',
      'values (1)',
    ]) {
      assert.deepEqual(
        (await tx.query<Record<string, number>>(statement)).map((row) => Object.values(row)),
        [[1]],
        statement,
      );
    }
    assert.deepEqual(
      await tx.query('UPDATE sample.note SET body = body WHERE id = $1 RETURNING id::text', [
        note1,
      ]),
      [{ id: note1 }],
    );
    assert.deepEqual(
      await tx.query(
        `MERGE INTO sample.note n USING (SELECT $1::uuid AS id) s ON n.id = s.id
         WHEN MATCHED THEN UPDATE SET body = n.body RETURNING n.id::text AS id`,
        [note2],
      ),
      [{ id: note2 }],
    );
    // Sent, and refused by the role's rights: the application may not delete here.
    assert.equal(
      seen(await refused(tx.attempt((inner) => inner.query('DELETE FROM sample.note')))),
      'denied 42501',
    );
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
      // The server refuses every further statement.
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
          tx.attempt(async (inner) => {
            await add(inner, 'inside a failed attempt');
            await inner.query('SELECT 1 / 0');
          }),
        ),
      ),
      'defect 22012',
    );
    assert.equal(
      await tx.attempt(async (inner) => {
        await add(inner, 'inside an attempt');
        // One inside another: the inner one fails alone.
        await refused(
          inner.attempt(async (innermost) => {
            await add(innermost, 'inside an inner attempt');
            throw new Error('the inner work stops');
          }),
        );
        await add(inner, 'after an inner attempt');
        return 'tried';
      }),
      'tried',
    );
    // A failure the attempt swallowed fails the attempt all the same.
    assert.equal(
      seen(
        await refused(
          tx.attempt(async (inner) => {
            await add(inner, 'inside a swallowing attempt');
            await inner.query('SELECT 1 / 0').catch(() => undefined);
          }),
        ),
      ),
      'defect null',
    );
    // An outer attempt that fails after an inner one ended well undoes both.
    await refused(
      tx.attempt(async (inner) => {
        await add(inner, 'outer, before');
        await refused(inner.attempt(() => Promise.reject(new Error('the first inner stops'))));
        await inner.attempt((innermost) => add(innermost, 'inner, ended well'));
        throw new Error('the outer work stops');
      }),
    );
    await add(tx, 'after the attempts');
  });

  // A statement the driver refuses before the server hears of it: the server knows of no
  // failure, and would keep the rest. A number too large for JSON is one.
  const unsendable = (tx: Transaction): Promise<unknown> =>
    tx.query('SELECT $1::jsonb AS held', [{ count: 1n }]).catch((caught: unknown) => caught);
  const quiet = await refused(
    db.inScope(tokenOf('adminA'), async (tx) => {
      await add(tx, 'before a failure of the driver');
      assert.equal(seen(await unsendable(tx)), 'defect null');
      await add(tx, 'after a failure of the driver');
      return 'all is well';
    }),
  );
  assert.equal(seen(quiet), 'defect null');
  await inside('adminA', async (tx) => {
    assert.equal(
      seen(
        await refused(
          tx.attempt(async (inner) => {
            await add(inner, 'attempt with a failure of the driver');
            await unsendable(inner);
          }),
        ),
      ),
      'defect null',
    );
  });
  assert.deepEqual(
    [
      'beside an attempt',
      'inside a failed attempt',
      'inside an attempt',
      'inside an inner attempt',
      'inside a swallowing attempt',
      'after an inner attempt',
      'outer, before',
      'inner, ended well',
      'after the attempts',
      'before a failure of the driver',
      'after a failure of the driver',
      'attempt with a failure of the driver',
    ].map(notes),
    [1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0],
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
  const of = (thrown: object, whileConnecting?: boolean): string =>
    seen(mapped(thrown, whileConnecting));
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
      // Two rows that an exclusion constraint keeps apart, as a unique index does.
      of({ code: '23P01', constraint: 'note_apart' }),
      of({ code: '57P01' }),
      of({ code: '08006' }),
      of({ code: '08P01', message: 'query_wait_timeout' }),
      // As the pooler of this version says them.
      of({ code: '08P01', message: 'client connections exceeded (max_user_client_connections)' }),
      of({ code: '08P01', message: 'no more connections allowed (max_client_conn)' }),
      of({ code: '08P01', message: 'something else of the protocol' }),
      of({ code: 'ECONNRESET' }),
      of(new Error('Connection terminated unexpectedly')),
      of(new Error('Client has encountered a connection error and is not queryable')),
      of(new Error('Client was closed and is not queryable')),
      of(new Error('Connection ended unexpectedly')),
      of(new Error('timeout exceeded when trying to connect'), true),
      of(new Error('Connection terminated due to connection timeout'), true),
      // Where no connection is asked for, a word of time is no sign of a full house.
      of(new Error('timeout exceeded when trying to connect')),
      of({ code: '57P03' }),
      // A code of the runtime is a mistake of ours, not the network.
      of({ code: 'ERR_INVALID_ARG_TYPE' }),
      of(new Error('anything else'), true),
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
      'unique 23P01',
      'gone 57P01',
      'gone 08006',
      'busy 08P01',
      'busy 08P01',
      'busy 08P01',
      'gone 08P01',
      'gone null',
      'gone null',
      'gone null',
      'gone null',
      'gone null',
      'busy null',
      'busy null',
      'defect null',
      'gone 57P03',
      'defect null',
      'defect null',
      'defect null',
      'defect XX000',
      'defect 99999',
    ],
  );
  // A name that is not a plain name of ours is not passed on.
  assert.equal(mapped({ code: '23505', constraint: 'Key (x)=(4471)' }).constraint, null);
  assert.equal(mapped({ code: '23505', constraint: 'note_pkey' }).constraint, 'note_pkey');
  assert.equal(mapped({ code: '23505', constraint: 'note_x (4471)' }).constraint, null);
  const own = new DatabaseError('busy');
  assert.equal(mapped(own), own);
});

test('inScope: an attempt that ends after the one around it was undone leaves the lock record alone [ADR-055]', async () => {
  /** Whether another transaction is kept from a row: it asks without waiting. */
  const held = (id: string): boolean =>
    (() => {
      try {
        return server.sql(name, `SELECT id FROM sample.item WHERE id = '${id}' FOR UPDATE NOWAIT`);
      } catch (error) {
        return String(error);
      }
    })().includes('could not obtain lock');
  const item = [{ table: 'sample.item', ids: [item1] }];
  const note = [{ table: 'sample.note', ids: [note1] }];
  /**
   * An attempt that fails while an attempt inside it is still running. The inner one ends
   * later, when its handle is over, and is given back to be waited for.
   */
  const leftRunning = async (
    tx: Transaction,
    first: (outer: Transaction) => Promise<unknown>,
  ): Promise<Promise<unknown>> => {
    let late: Promise<unknown> = Promise.resolve();
    await refused(
      tx.attempt(async (outer) => {
        await first(outer);
        await new Promise<void>((started) => {
          late = refused(
            outer.attempt(async () => {
              started();
              await new Promise((resolve) => setTimeout(resolve, 100));
              throw new Error('the inner attempt stops');
            }),
          );
        });
        throw new Error('the outer attempt stops');
      }),
    );
    return late;
  };

  // A lock of the undone attempt is not remembered: asked again, the row is taken again.
  await inside('adminA', async (tx) => {
    await await leftRunning(tx, (outer) => outer.takeLocks(item));
    assert.ok(!held(item1), 'the undone attempt gave its lock back');
    assert.deepEqual(await tx.takeLocks(item), item);
    assert.ok(held(item1), 'the record said the row was held, and nothing was sent');
  });

  // A lock taken after the undone attempt is not forgotten: a wrong order is still refused.
  await inside('adminA', async (tx) => {
    const late = await leftRunning(tx, () => Promise.resolve());
    await tx.takeLocks(item);
    await late;
    assert.match(String(await refused(tx.takeLocks(note))), /locks are taken in ascending place/);
  });

  // And a right order is not refused for a lock that is no longer held.
  await inside('adminA', async (tx) => {
    await await leftRunning(tx, (outer) => outer.takeLocks(item));
    assert.deepEqual(await tx.takeLocks(note), note);
  });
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
    // A failed attempt does not forget what was taken before it.
    await refused(tx.attempt(() => Promise.reject(new Error('the attempt stops'))));
    assert.match(
      String(await refused(tx.takeLocks(note([note1])))),
      /locks are taken in ascending place/,
    );
  });
  assert.ok(!held('sample.item', item1), 'the end of the transaction gives every lock back');

  // The next transaction has a record of its own.
  await inside('adminA', async (tx) => {
    await tx.takeLocks(note([note1], 'share'));
    const stop = new Error('the attempt stops');
    assert.equal(
      await refused(
        tx.attempt(async (inner) => {
          await inner.takeLocks(item([item1]));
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
    assert.deepEqual(await tx.attempt((inner) => inner.takeLocks(item([item1]))), [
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

test('locks: two transactions that wait for each other get the deadlock answer before their lock wait ends [ADR-055]', async (t) => {
  // Raw clients, because the handle of a scope orders the locks and lets no such ring be made.
  const clients = [1, 2].map(
    () => new Client({ connectionString: pooler.url(name, 'rcm_application') }),
  );
  const ask = (client: Client, text: string): Promise<QueryResult> =>
    client.query({ text, queryMode: 'extended' } as { text: string });
  const lock = (row: string): string => `SELECT id FROM sample.item WHERE id = '${row}' FOR UPDATE`;
  try {
    await Promise.all(clients.map((client) => client.connect()));
    const sides = clients.map((client, at) => ({
      client,
      own: at === 0 ? item1 : item2,
      other: at === 0 ? item2 : item1,
    }));
    await Promise.all(
      sides.map(async ({ client, own }) => {
        await ask(client, 'BEGIN');
        assert.equal((await ask(client, lock(own))).rowCount, 1);
      }),
    );

    // Each holds its row by now, so whoever asks second closes the ring.
    const started = performance.now();
    const ends = await Promise.all(
      sides.map(async ({ client, other }) => {
        try {
          await ask(client, lock(other));
          // A transaction that had failed would answer ROLLBACK here.
          return (await ask(client, 'COMMIT')).command;
        } catch (error) {
          await ask(client, 'ROLLBACK');
          return (error as { code?: string }).code;
        }
      }),
    );
    const took = Math.round(performance.now() - started);
    t.diagnostic(`ended as ${ends.join(' and ')} after ${String(took)} ms`);
    assert.deepEqual(ends.toSorted(), ['40P01', 'COMMIT']);
    assert.ok(took < 2000, `it took ${String(took)} ms`);
  } finally {
    await Promise.all(clients.map((client) => client.end()));
  }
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
  assert.ok(waited >= 1900 && waited < 3000, `waited ${String(waited)} ms`);
  // The connection that was held serves the next one.
  assert.equal(await inside('adminB', (tx) => firmOf(tx), one), firmB);

  // The pooler's own wait, when every server connection is taken: the same word.
  const wide = database(serverConnections + 1);
  let open = (): void => undefined;
  const door = new Promise<void>((resolve) => {
    open = resolve;
  });
  // Both hold a server connection before the third asks: each says when its work began.
  const begun: Promise<void>[] = [];
  const holders = Array.from({ length: serverConnections }, () => {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    begun.push(promise);
    return inside(
      'adminA',
      () => {
        resolve(undefined);
        return door;
      },
      wide,
    );
  });
  await Promise.all(begun);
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
  // After a work that threw as well.
  let thrown: Transaction | undefined;
  await refused(
    db.inScope(tokenOf('adminA'), (tx) => {
      thrown = tx;
      return Promise.reject(new Error('the work stops'));
    }),
  );
  assert.ok(thrown);
  assert.match(String(await refused(thrown.query('SELECT 1'))), /this handle is over/);
});

test('inScope: a handle carries one call at a time, and an attempt has its own [ADR-041]', async () => {
  const alone = /one call at a time/;
  const open = /an attempt is open on this handle/;
  const lock = [{ table: 'sample.note', ids: [note1] }];

  await inside('adminA', async (tx) => {
    // Two calls side by side: the second is refused before anything of it is sent.
    const [first, second] = await Promise.allSettled([
      tx.query('SELECT pg_sleep(0.05)'),
      add(tx, 'beside a running call'),
    ]);
    assert.equal(first.status, 'fulfilled');
    assert.match(String(second.status === 'rejected' && second.reason), alone);
    const [locking, beside] = await Promise.allSettled([tx.takeLocks(lock), tx.query('SELECT 1')]);
    assert.equal(locking.status, 'fulfilled');
    assert.match(String(beside.status === 'rejected' && beside.reason), alone);

    // While an attempt is open, the handle outside it is not used: a second attempt
    // beside the first could undo the first one's rows, or be undone with it.
    const stop = new Error('the first attempt stops');
    const inserted = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    let inner: Transaction | undefined;
    const running = tx.attempt(async (given) => {
      inner = given;
      await add(given, 'first of two attempts');
      inserted.resolve(undefined);
      await gate.promise;
      throw stop;
    });
    const second2 = (): Promise<unknown> =>
      tx.attempt((given) => add(given, 'second of two attempts'));
    // Its savepoint is on the way: an attempt is open from there to the end of it.
    assert.match(String(await refused(second2())), open);
    await inserted.promise;
    for (const use of [
      second2,
      () => add(tx, 'beside an open attempt'),
      () => tx.takeLocks(lock),
    ]) {
      assert.match(String(await refused(use())), open);
    }
    gate.resolve(undefined);
    assert.equal(await refused(running), stop);
    // The handle of an attempt ends with it.
    assert.ok(inner);
    for (const use of [inner.query('SELECT 1'), inner.attempt(() => Promise.resolve(1))]) {
      assert.match(String(await refused(use)), /the attempt of this handle is over/);
    }
    await add(tx, 'after the two attempts');
  });

  // A work that returns while an attempt of it is open: nothing of it is kept.
  const begun = Promise.withResolvers<undefined>();
  const door = Promise.withResolvers<undefined>();
  let left: Promise<unknown> = Promise.resolve();
  const hasty = await refused(
    db.inScope(tokenOf('adminA'), async (tx) => {
      await add(tx, 'before an attempt left open');
      left = refused(
        tx.attempt(async (given) => {
          await add(given, 'in an attempt left open');
          begun.resolve(undefined);
          await door.promise;
          await add(given, 'late in an attempt left open');
        }),
      );
      await begun.promise;
      return 'done';
    }),
  );
  assert.ok(hasty instanceof Error && !(hasty instanceof DatabaseError));
  assert.match(hasty.message, early);
  door.resolve(undefined);
  assert.match(String(await left), /handle is over/);

  // … or while a call of it is on the way.
  let onTheWay: Promise<unknown> = Promise.resolve();
  const hastier = await refused(
    db.inScope(tokenOf('adminA'), async (tx) => {
      await add(tx, 'before a call left running');
      onTheWay = tx.query(
        `INSERT INTO sample.note (id, firm_id, body)
           SELECT pg_catalog.uuidv7(), $1, 'a call left running' FROM pg_sleep(0.2)`,
        [tx.principal.firmId],
      );
      return 'done';
    }),
  );
  assert.match(String(hastier), early);
  // The call itself came to its end, and was undone with the rest.
  await onTheWay;
  assert.deepEqual(await warned(), []);

  // An attempt whose work returns while an attempt inside it is open fails, with all of
  // both, and the transaction goes on.
  await inside('adminA', async (tx) => {
    const within = Promise.withResolvers<undefined>();
    const never = Promise.withResolvers<undefined>();
    let innermost: Promise<unknown> = Promise.resolve();
    const outer = await refused(
      tx.attempt(async (given) => {
        await add(given, 'outer part');
        innermost = refused(
          given.attempt(async (deeper) => {
            await add(deeper, 'inner part');
            within.resolve(undefined);
            await never.promise;
          }),
        );
        await within.promise;
      }),
    );
    assert.match(String(outer), early);
    await add(tx, 'after an attempt left open inside');
    never.resolve(undefined);
    assert.match(String(await innermost), /the attempt of this handle is over/);
    await add(tx, 'and after its end');
  });

  assert.deepEqual(
    [
      'beside a running call',
      'first of two attempts',
      'second of two attempts',
      'beside an open attempt',
      'after the two attempts',
      'before an attempt left open',
      'in an attempt left open',
      'late in an attempt left open',
      'before a call left running',
      'a call left running',
      'outer part',
      'inner part',
      'after an attempt left open inside',
      'and after its end',
    ].map(notes),
    [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 1],
  );
});

test('inScope: an attempt never outlives the transaction it began in [SR-P2-025]', async () => {
  // One connection, so the next caller is served by the one this work had.
  const one = database(1);
  const hold = Promise.withResolvers<undefined>();
  const strays: Promise<unknown>[] = [];
  for (const leave of ['throws', 'returns'] as const) {
    const given: Transaction[] = [];
    const outcome = await refused(
      one.inScope(tokenOf('adminA'), async (tx) => {
        // Its savepoint is on the way when the work ends.
        const stray = refused(
          tx.attempt(async (inner) => {
            given.push(inner);
            await hold.promise;
          }),
        );
        strays.push(stray);
        if (leave === 'throws') await Promise.all([stray, tx.query('SELECT 1')]);
      }),
    );
    assert.match(String(outcome), leave === 'throws' ? /an attempt is open/ : early);
    // Another firm has the connection now. The attempt's work was never run, so no handle
    // of the first firm reads or writes here.
    const read = await inside(
      'adminB',
      async (tx) => {
        const through = await Promise.all(
          given.map((handle) => handle.query('SELECT platform.scope_firm() AS firm').catch(String)),
        );
        return { through, firm: await firmOf(tx) };
      },
      one,
    );
    assert.deepEqual(read, { through: [], firm: firmB });
  }
  hold.resolve(undefined);
  for (const stray of strays) {
    assert.match(String(await stray), /the transaction of this handle is over/);
  }
});

test('inScope: what an attempt reported is what was kept, whenever the work moves on [ADR-041]', async () => {
  const turns = async (count: number): Promise<void> => {
    for (let turn = 0; turn < count; turn += 1) await Promise.resolve();
  };
  const wrong: string[] = [];
  for (const ends of ['well', 'badly'] as const) {
    for (const then of ['calls', 'returns'] as const) {
      for (let wait = 0; wait < 6; wait += 1) {
        const body = `an attempt that ends ${ends}, the work ${then} ${String(wait)} turns on`;
        const done = Promise.withResolvers<undefined>();
        let attempt: Promise<string> = Promise.resolve('');
        const outcome = await db
          .inScope(tokenOf('adminA'), async (tx) => {
            attempt = tx
              .attempt(async (inner) => {
                await add(inner, body);
                done.resolve(undefined);
                if (ends === 'badly') throw new Error('stop');
              })
              .then(
                () => 'kept',
                () => 'undone',
              );
            // The work of the attempt has ended; the attempt itself has not.
            await done.promise;
            await turns(wait);
            if (then === 'returns') return;
            await add(tx, `${body}, beside`).catch(() => undefined);
            await attempt;
          })
          .then(
            () => 'kept',
            () => 'undone',
          );
        const said = outcome === 'kept' ? await attempt : 'undone';
        const kept = notes(body) === 1 ? 'kept' : 'undone';
        if (said !== kept) wrong.push(`${body}: said ${said}, was ${kept}`);
        // A work that returns before its attempt has ended keeps nothing.
        if (then === 'returns' && outcome === 'kept') wrong.push(`${body}: the work was kept`);
      }
    }
  }
  assert.deepEqual(wrong, []);

  // An attempt whose work returns while a call of its own handle runs: that attempt alone
  // is undone.
  let late: Promise<unknown> = Promise.resolve();
  const hasty = await inside('adminA', async (tx) => {
    await add(tx, 'before an attempt with a call left running');
    let given: Transaction | undefined;
    const attempt = refused(
      tx.attempt((inner) => {
        given = inner;
        late = inner.query(
          `INSERT INTO sample.note (id, firm_id, body)
             SELECT pg_catalog.uuidv7(), $1, 'a call left running in an attempt'
               FROM pg_sleep(0.2)`,
          [inner.principal.firmId],
        );
        return Promise.resolve();
      }),
    );
    // Its handle is over as soon as its work has ended, not when its last call has.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(given);
    assert.match(
      String(await refused(given.query('SELECT 1'))),
      /the attempt of this handle is over/,
    );
    const error = await attempt;
    await add(tx, 'after an attempt with a call left running');
    return error;
  });
  assert.match(String(hasty), early);
  // The call itself came to its end, and was undone with its attempt.
  await late;
  assert.deepEqual(
    [
      'before an attempt with a call left running',
      'a call left running in an attempt',
      'after an attempt with a call left running',
    ].map(notes),
    [1, 0, 1],
  );

  // A call of several statements that is on the way when the work ends sends no more:
  // the next one would come after the end of the transaction.
  let locking: Promise<unknown> = Promise.resolve();
  const cut = await refused(
    db.inScope(tokenOf('adminA'), (tx) => {
      locking = refused(
        tx.takeLocks([
          { table: 'sample.note', ids: [note1] },
          { table: 'sample.item', ids: [item1] },
        ]),
      );
      return Promise.resolve();
    }),
  );
  assert.match(String(cut), early);
  assert.match(String(await locking), /the transaction of this handle is over/);
  assert.deepEqual(await warned(), []);
});

test('inScope: in works made by chance, a row is kept when all around it said so, and only then [ADR-041]', async () => {
  // The same works on every run: a small generator with a fixed start.
  let state = 20261226;
  const pick = (below: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  const said = (promise: Promise<unknown>): Promise<boolean> =>
    promise.then(
      () => true,
      () => false,
    );
  /** A row, and all that must have ended well for it to be kept. */
  const rows: { body: string; around: Promise<boolean>[] }[] = [];
  const lock = [{ table: 'sample.note', ids: [note1] }];

  for (let run = 0; run < 400; run += 1) {
    /** Every handle the work was given, with what stands around a row sent through it. */
    const handles: { tx: Transaction; around: Promise<boolean>[] }[] = [];
    const loose: Promise<unknown>[] = [];

    async function play(tx: Transaction, around: Promise<boolean>[], depth: number): Promise<void> {
      handles.push({ tx, around });
      for (let steps = 1 + pick(4); steps > 0; steps -= 1) {
        const step = pick(10);
        // A call or an attempt is waited for, or left to run beside what follows.
        const isAwaited = pick(3) > 0;
        let begun: Promise<unknown> = Promise.resolve();
        if (step < 4) {
          // A row: mostly through this handle, at times through any the work has seen.
          const through = pick(4) > 0 ? { tx, around } : handles[pick(handles.length)];
          assert.ok(through);
          const body = `by chance ${String(rows.length)}`;
          begun = said(add(through.tx, body));
          rows.push({ body, around: [...through.around, begun as Promise<boolean>] });
        } else if (step < 7 && depth < 3) {
          const fails = pick(3) === 0;
          const mine = Promise.withResolvers<boolean>();
          begun = said(
            tx.attempt(async (inner) => {
              await play(inner, [...around, mine.promise], depth + 1);
              if (fails) throw new Error('stop');
            }),
          ).then(mine.resolve);
        } else if (step === 7) {
          begun = said(tx.takeLocks(lock));
        } else {
          for (let turns = pick(5); turns > 0; turns -= 1) await Promise.resolve();
        }
        loose.push(begun);
        if (isAwaited) await begun;
      }
    }

    const whole = Promise.withResolvers<boolean>();
    whole.resolve(await said(db.inScope(tokenOf('adminA'), (tx) => play(tx, [whole.promise], 0))));
    await Promise.all(loose);
  }

  const kept = new Set(
    server.sql(name, `SELECT body FROM sample.note WHERE body LIKE 'by chance %'`).split('\n'),
  );
  const wrong: string[] = [];
  for (const { body, around } of rows) {
    const wasSaid = (await Promise.all(around)).every(Boolean);
    if (wasSaid !== kept.has(body)) {
      wrong.push(`${body}: ${wasSaid ? 'said kept, is gone' : 'said undone, is kept'}`);
    }
  }
  assert.deepEqual(wrong, []);
  // Enough of both, or the works prove nothing.
  const all = rows.length;
  assert.ok(
    kept.size > all / 20 && kept.size < all - all / 20,
    `${String(kept.size)} of ${String(all)}`,
  );
  assert.deepEqual(await warned(), []);
});

test('inScope: a lost connection fails its own work, and the next call is served [ADR-041]', async () => {
  const one = database(1);
  const logins = (): number => (pooler.log().match(/login attempt/g) ?? []).length;
  const stop = new Error('the work stops');
  let afterwards: unknown;
  const error = await refused(
    one.inScope(tokenOf('adminA'), async (tx) => {
      await add(tx, 'on a connection that is lost');
      const [backend] = await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      server.sql(name, `SELECT pg_terminate_backend(${String(backend?.pid)})`);
      // The word of it arrives while the work does something else.
      await new Promise((resolve) => setTimeout(resolve, 300));
      afterwards = await refused(tx.query('SELECT 1'));
      throw stop;
    }),
  );
  assert.ok(afterwards instanceof DatabaseError);
  assert.equal(afterwards.kind, 'gone');
  // The work's own error, not that of the rollback that could not be sent.
  assert.equal(error, stop);
  assert.equal(notes('on a connection that is lost'), 0);
  assert.equal(await inside('adminB', firmOf, one), firmB);

  // The same inside an attempt: its own error is thrown on.
  const lost = await refused(
    one.inScope(tokenOf('adminA'), (tx) =>
      tx.attempt(async (inner) => {
        const [backend] = await inner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        server.sql(name, `SELECT pg_terminate_backend(${String(backend?.pid)})`);
        await new Promise((resolve) => setTimeout(resolve, 300));
        throw stop;
      }),
    ),
  );
  assert.equal(lost, stop);

  // The server ends a transaction that stays idle too long, and the work is told why.
  const idle = await refused(
    database(1, undefined, strict).inScope(tokenOf('adminA'), async (tx) => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return tx.query('SELECT 1');
    }),
  );
  assert.equal(seen(idle), 'timeout 25P03');

  // A commit the database refuses: nothing is kept, and the connection serves on.
  assert.equal(await inside('adminA', firmOf, one), firmA);
  const before = logins();
  const unkept = await refused(
    one.inScope(tokenOf('adminA'), async (tx) => {
      await add(tx, 'before a refused commit');
      await tx.query(
        `INSERT INTO sample.item (id, firm_id, note_id)
         VALUES (pg_catalog.uuidv7(), $1, pg_catalog.uuidv7())`,
        [tx.principal.firmId],
      );
    }),
  );
  assert.ok(unkept instanceof DatabaseError);
  assert.deepEqual(
    [unkept.kind, unkept.code, unkept.constraint],
    ['reference', '23503', 'item_note_id_fkey'],
  );
  assert.equal(notes('before a refused commit'), 0);
  assert.equal(await inside('adminB', firmOf, one), firmB);
  assert.equal(logins(), before);

  // Many transactions on one connection leave nothing behind on it.
  for (let turn = 0; turn < 12; turn += 1) await inside('adminA', firmOf, one);
  assert.deepEqual(await warned(), []);
});

/** The limit of a work in the tests below, in milliseconds. */
const short = 300;
const limited = (workLimit = short): Database => database(1, undefined, name, workLimit);
/** A promise that no work sees settle; the end of its test lets go of whoever waits. */
function never(t: TestContext): Promise<undefined> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  t.after(() => {
    resolve(undefined);
  });
  return promise;
}
const pause = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time));
const pidOf = async (tx: Transaction): Promise<number> =>
  (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))[0]?.pid ?? 0;
/** Until the server has ended a connection, and with it whatever was open on it. */
async function gone(pid: number): Promise<void> {
  const until = Date.now() + 10_000;
  while (count(`SELECT count(*) FROM pg_stat_activity WHERE pid = ${String(pid)}`) > 0) {
    assert.ok(Date.now() < until, 'the server still holds the connection');
    await pause(50);
  }
}
/** What a call was refused with, and after how long. */
async function timed(call: () => Promise<unknown>): Promise<{ error: unknown; took: number }> {
  const started = performance.now();
  const error = await refused(call());
  return { error, took: performance.now() - started };
}
/** A test of a work that hangs fails after this long, where nothing ends the work. */
const patience = { timeout: 20_000 };

test(
  'workLimit: works that never settle do not keep the connections of the pool [NFR-RES-01]',
  patience,
  async (t) => {
    const one = limited();
    const pids: number[] = [];
    // One that waits for the connection meanwhile is served when the limit comes.
    const begun = Promise.withResolvers<undefined>();
    const hung = refused(
      one.inScope(tokenOf('adminA'), () => {
        begun.resolve(undefined);
        return never(t);
      }),
    );
    await begun.promise;
    assert.equal(await inside('adminB', firmOf, one), firmB);
    assert.equal(seen(await hung), 'timeout null');
    for (let turn = 0; turn < 5; turn += 1) {
      const { error, took } = await timed(() =>
        one.inScope(tokenOf('adminA'), async (tx) => {
          pids.push(await pidOf(tx));
          await add(tx, 'of a work that never settles');
          return never(t);
        }),
      );
      assert.equal(seen(error), 'timeout null');
      assert.ok(took >= short - 10 && took < 5000, `it took ${String(took)} ms`);
    }
    // The next call is served, and by none of the connections that were given up.
    const next = await inside('adminB', async (tx) => [await firmOf(tx), await pidOf(tx)], one);
    assert.equal(next[0], firmB);
    assert.equal(new Set([...pids, next[1]]).size, 6);
    for (const pid of pids) await gone(pid);
    assert.equal(notes('of a work that never settles'), 0);
    assert.deepEqual([await warned(), untaken], [[], []]);
  },
);

test('workLimit: a statement on its way is not waited for [NFR-RES-01]', patience, async () => {
  const one = limited();
  let pid = 0;
  let onTheWay: Promise<unknown> = Promise.resolve();
  const slow = async (tx: Transaction): Promise<unknown> => {
    pid = await pidOf(tx);
    onTheWay = refused(
      tx.query(
        `INSERT INTO sample.note (id, firm_id, body)
             SELECT pg_catalog.uuidv7(), $1, 'on its way at the limit' FROM pg_sleep(8)`,
        [tx.principal.firmId],
      ),
    );
    return onTheWay;
  };
  const waiting = await timed(() => one.inScope(tokenOf('adminA'), slow));
  assert.equal(seen(waiting.error), 'timeout null');
  assert.ok(waiting.took < 5000, `it took ${String(waiting.took)} ms`);
  assert.equal(await inside('adminB', firmOf, one), firmB);
  // The work is told that its connection ended.
  assert.equal(seen(await onTheWay), 'gone null');
  await gone(pid);

  // A work that ended and left one running: its value is not kept, its error is thrown.
  const returned = await timed(() =>
    one.inScope(tokenOf('adminA'), async (tx) => {
      void slow(tx);
      await pause(100);
      return 'done';
    }),
  );
  assert.equal(seen(returned.error), 'timeout null');
  assert.ok(returned.took < 5000, `it took ${String(returned.took)} ms`);
  await gone(pid);
  const stop = new Error('the work stops');
  const threw = await timed(() =>
    one.inScope(tokenOf('adminA'), async (tx) => {
      void slow(tx);
      await pause(100);
      throw stop;
    }),
  );
  assert.equal(threw.error, stop);
  assert.ok(threw.took < 5000, `it took ${String(threw.took)} ms`);
  await gone(pid);
  assert.equal(await inside('adminB', firmOf, one), firmB);
  assert.equal(notes('on its way at the limit'), 0);
  assert.deepEqual([await warned(), untaken], [[], []]);
});

test(
  'workLimit: what a work comes to after the limit is dropped [NFR-RES-01]',
  patience,
  async () => {
    const one = limited();
    for (const late of ['resolves', 'rejects'] as const) {
      const gate = Promise.withResolvers<undefined>();
      const ended = Promise.withResolvers<undefined>();
      let pid = 0;
      let wrote: unknown;
      const call = one.inScope(tokenOf('adminA'), async (tx) => {
        pid = await pidOf(tx);
        await add(tx, `before the limit, ${late}`);
        await gate.promise;
        wrote = await refused(add(tx, `after the limit, ${late}`));
        ended.resolve(undefined);
        if (late === 'rejects') throw new Error('too late');
        return 'too late';
      });
      assert.equal(seen(await refused(call)), 'timeout null', late);
      gate.resolve(undefined);
      // Another firm is served by the pool while the late work goes on.
      const other = await inside(
        'adminB',
        async (tx) => {
          await ended.promise;
          return firmOf(tx);
        },
        one,
      );
      assert.equal(other, firmB, late);
      assert.match(String(wrote), /the transaction of this handle is over/, late);
      await gone(pid);
      assert.equal(notes(`before the limit, ${late}`), 0);
      assert.equal(notes(`after the limit, ${late}`), 0);
    }
    assert.deepEqual([await warned(), untaken], [[], []]);
  },
);

test('workLimit: every handle is over when the limit comes [NFR-RES-01]', patience, async () => {
  const one = limited();
  const gate = Promise.withResolvers<undefined>();
  const handles: Transaction[] = [];
  let attempts: Promise<unknown> = Promise.resolve();
  const { error } = await timed(() =>
    one.inScope(tokenOf('adminA'), async (tx) => {
      handles.push(tx);
      attempts = refused(
        tx.attempt(async (inner) => {
          handles.push(inner);
          await inner.attempt(async (deeper) => {
            handles.push(deeper);
            await add(deeper, 'in an attempt at the limit');
            await gate.promise;
          });
        }),
      );
      await attempts;
    }),
  );
  assert.equal(seen(error), 'timeout null');
  assert.equal(handles.length, 3);
  const use = async (): Promise<void> => {
    for (const [index, handle] of handles.entries()) {
      for (const call of [
        handle.query('SELECT 1'),
        handle.takeLocks([{ table: 'sample.note', ids: [note1] }]),
        handle.attempt(() => Promise.resolve(1)),
      ]) {
        assert.match(
          String(await refused(call)),
          index === 0 ? /the transaction of this handle is over/ : /the attempt of this handle is/,
        );
      }
    }
  };
  await use();
  // The same while the pool serves another firm, and when the attempts come to an end.
  await inside(
    'adminB',
    async (tx) => {
      await use();
      gate.resolve(undefined);
      assert.match(String(await attempts), /handle is over/);
      await use();
      assert.equal(await firmOf(tx), firmB);
    },
    one,
  );
  assert.equal(await inside('adminA', firmOf, one), firmA);
  assert.equal(notes('in an attempt at the limit'), 0);
  assert.deepEqual([await warned(), untaken], [[], []]);
});

test('workLimit: a work under the limit is left alone, and its timer goes with it [NFR-RES-01]', async (t) => {
  // An odd number, which no other timer of the process has.
  const limit = 2017;
  const set = t.mock.method(globalThis, 'setTimeout');
  const cleared = t.mock.method(globalThis, 'clearTimeout');
  /** How many timers of the limit were made since the last look, and how many are left. */
  const timers = (): [number, number] => {
    const mine = set.mock.calls.filter((call) => call.arguments[1] === limit);
    const over = new Set(cleared.mock.calls.map((call) => call.arguments[0]));
    const left = mine.filter(({ result }) => !over.has(result));
    set.mock.resetCalls();
    cleared.mock.resetCalls();
    return [mine.length, left.length];
  };
  const one = limited(limit);
  const pid = await inside('adminA', pidOf, one);
  assert.deepEqual(timers(), [1, 0]);
  // Statements for half of the limit.
  const [slept] = await inside(
    'adminA',
    async (tx) => {
      await add(tx, 'under the limit');
      await tx.query('SELECT pg_sleep(1)');
      return [await pidOf(tx)];
    },
    one,
  );
  assert.equal(slept, pid);
  assert.equal(notes('under the limit'), 1);
  assert.deepEqual(timers(), [1, 0]);
  const stop = new Error('the work stops');
  assert.equal(await refused(one.inScope(tokenOf('adminA'), () => Promise.reject(stop))), stop);
  assert.equal(
    await refused(
      one.inScope(tokenOf('adminA'), () => {
        throw stop;
      }),
    ),
    stop,
  );
  assert.deepEqual(timers(), [2, 0]);
  // The connection was given back each time, not ended.
  assert.equal(await inside('adminA', pidOf, one), pid);
  // No work, no limit of one.
  timers();
  assert.deepEqual(await one.inScope(tokenOf('nobody'), () => Promise.resolve(1)), {
    opened: false,
  });
  assert.deepEqual(timers(), [0, 0]);

  // One that settles just before its limit, and what is after it.
  const near = limited();
  assert.equal(
    await inside('adminA', () => pause(short - 50).then(() => 'in time'), near),
    'in time',
  );
  await pause(100);
  assert.equal(await inside('adminB', firmOf, near), firmB);
  assert.deepEqual([await warned(), untaken], [[], []]);
});

test('workLimit: by default a second above the limit of the database, which answers first [NFR-RES-19]', async (t) => {
  const set = t.mock.method(globalThis, 'setTimeout');
  const [limit] = await inside('adminA', (tx) =>
    tx.query<{ limit: string }>(`SELECT current_setting('transaction_timeout') AS limit`),
  );
  assert.deepEqual(limit, { limit: '15s' });
  assert.equal(set.mock.calls.filter((call) => call.arguments[1] === 16_000).length, 1);
});

test('workLimit: a limit that is no time is refused when the database is opened [NFR-RES-11]', () => {
  const open = (workLimit: unknown): Database =>
    openDatabase({
      connectionString: pooler.url(name, 'rcm_application'),
      tables: declared,
      connections: 1,
      workLimit: workLimit as number,
    });
  // The last is more than a timer holds, which would make it one of 1 ms.
  for (const wrong of [0, -1, 1.5, '300', 'soon', null, Number.NaN, Infinity, 2 ** 31]) {
    assert.throws(() => open(wrong), /workLimit is a whole number of milliseconds/, String(wrong));
  }
  for (const right of [1, 2 ** 31 - 1]) opened.push(open(right));
});

test(
  'workLimit: a database is ended although a work of it hangs [NFR-RES-01]',
  patience,
  async (t) => {
    const one = limited();
    const begun = Promise.withResolvers<undefined>();
    const hung = refused(
      one.inScope(tokenOf('adminA'), () => {
        begun.resolve(undefined);
        return never(t);
      }),
    );
    await begun.promise;
    const started = performance.now();
    await one.end();
    const took = performance.now() - started;
    assert.ok(took < 5000, `it took ${String(took)} ms`);
    assert.equal(seen(await hung), 'timeout null');
    assert.deepEqual([await warned(), untaken], [[], []]);
  },
);

test('inScope: a server that does not answer is "busy", one that is not there is "gone" [NFR-RES-08]', async () => {
  // It takes the connection and says nothing.
  const taken = new Set<Socket>();
  const silent = createServer((socket) => void taken.add(socket));
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const address = silent.address();
  assert.ok(address !== null && typeof address === 'object');
  const at = `postgres://rcm_application@127.0.0.1:${String(address.port)}/nowhere`;
  const mute = openDatabase({ connectionString: at, tables: declared, connections: 1 });
  opened.push(mute);
  const started = Date.now();
  const unanswered = await refused(mute.inScope(tokenOf('adminA'), () => Promise.resolve(1)));
  const waited = Date.now() - started;
  for (const socket of taken) socket.destroy();
  await new Promise((resolve) => silent.close(resolve));
  assert.equal(seen(unanswered), 'busy null');
  assert.ok(waited >= 1900 && waited < 3000, `waited ${String(waited)} ms`);
  // Nobody listens there any more.
  assert.equal(
    seen(await refused(mute.inScope(tokenOf('adminA'), () => Promise.resolve(1)))),
    'gone null',
  );

  // A database that was ended is a mistake of the caller, not a full house: no retry helps.
  const ended = database(1);
  assert.equal(await inside('adminA', firmOf, ended), firmA);
  await ended.end();
  await ended.end();
  const late = await refused(ended.inScope(tokenOf('adminA'), () => Promise.resolve(1)));
  assert.ok(late instanceof Error && !(late instanceof DatabaseError));
  assert.match(late.message, /this database was ended/);
});

/**
 * Stands between the pool and the pooler. What it does with the next thing the pool
 * sends: passes it on, keeps it and says nothing, or ends the connection.
 */
async function relay(
  t: TestContext,
): Promise<{ to: string; does: (what: 'pass' | 'mute' | 'cut') => void; held: () => number }> {
  const url = new URL(pooler.url(name, 'rcm_application'));
  const [host, port] = [url.hostname, Number(url.port)];
  const near = new Set<Socket>();
  let now: 'pass' | 'mute' | 'cut' = 'pass';
  const between = createServer((socket) => {
    const far = connect(port, host);
    near.add(socket);
    socket.on('data', (sent) => {
      if (now === 'pass') far.write(sent);
      if (now === 'cut') socket.destroy();
    });
    far.on('data', (answer) => void socket.write(answer));
    for (const [one, other] of [
      [socket, far],
      [far, socket],
    ] as const) {
      one.on('error', () => other.destroy());
      one.on('close', () => {
        near.delete(socket);
        other.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => between.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of near) socket.destroy();
    between.close();
  });
  const address = between.address();
  assert.ok(address !== null && typeof address === 'object');
  url.port = String(address.port);
  return { to: url.href, does: (what) => void (now = what), held: () => near.size };
}
const reached = async (on: Database, limit: number): Promise<{ is: boolean; took: number }> => {
  const started = performance.now();
  return { is: await on.reachable(limit), took: performance.now() - started };
};
const timers = (): number =>
  process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
/** How often a connection was made to the pooler. */
const connected = (): number => (pooler.log().match(/login attempt/g) ?? []).length;
/** Waits until something is so, and fails when it is not in five seconds. */
async function until(isSo: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!isSo()) {
    assert.ok(Date.now() < deadline, 'it did not come');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test(
  'reachable: true when the database answers, a thousand times, and nothing is left [NFR-AVL]',
  patience,
  async () => {
    const one = database(1);
    assert.equal(await one.reachable(1000), true);
    // Somebody else's timer that ends while this runs is no business of this test: on a busy
    // machine there is always one (a pool's idle connection, the runner itself).
    setTimeout(() => undefined, 30);
    const [made, waiting] = [connected(), timers()];
    for (let turn = 0; turn < 1000; turn += 1) assert.equal(await one.reachable(60_000), true);
    // All were served by the one connection, and no timer of a minute waits for its end.
    assert.equal(connected(), made);
    assert.ok(timers() <= waiting, `timers before ${String(waiting)}, after ${String(timers())}`);
    assert.equal(await inside('adminA', firmOf, one), firmA);
    await one.end();
    assert.equal(await one.reachable(1000), false);
    assert.deepEqual([await warned(), untaken], [[], []]);
  },
);

test(
  'reachable: false within the limit when every connection is busy, and the pool is not harmed [NFR-AVL]',
  patience,
  async () => {
    const one = database(1);
    const go = Promise.withResolvers<undefined>();
    const begun = Promise.withResolvers<undefined>();
    const work = inside(
      'adminA',
      async (tx) => {
        begun.resolve(undefined);
        await go.promise;
        return firmOf(tx);
      },
      one,
    );
    await begun.promise;
    const made = connected();
    const answers = await Promise.all([reached(one, 200), reached(one, 200), reached(one, 200)]);
    for (const { is, took } of answers) {
      assert.equal(is, false);
      assert.ok(took >= 190 && took < 1000, `it took ${String(took)} ms`);
    }
    // The connection comes to those that wait no more, and each passes it on unspoiled.
    go.resolve(undefined);
    assert.equal(await work, firmA);
    assert.equal(await inside('adminB', firmOf, one), firmB);
    assert.equal(await one.reachable(1000), true);
    assert.equal(connected(), made, 'the connection was not kept');
    assert.deepEqual([await warned(), untaken], [[], []]);
  },
);

test(
  'reachable: a connection that does not answer in time, or is lost, serves nobody after it [NFR-AVL]',
  patience,
  async (t) => {
    const { to, does, held } = await relay(t);
    const one = openDatabase({ connectionString: to, tables: declared, connections: 1 });
    opened.push(one);
    assert.equal(await one.reachable(1000), true);
    assert.equal(held(), 1);

    does('mute');
    const { is, took } = await reached(one, 200);
    assert.equal(is, false);
    assert.ok(took >= 190 && took < 1000, `it took ${String(took)} ms`);
    await until(() => held() === 0);
    // A connection that is taken and never let in: the limit counts there too, and the pool
    // gives the connection up at the end of its own wait.
    const again = await reached(one, 200);
    assert.equal(again.is, false);
    assert.ok(again.took < 1000, `it took ${String(again.took)} ms`);
    await until(() => held() === 0);

    does('pass');
    assert.equal(await one.reachable(1000), true);
    // Ended while the question is on the way: no error of it reaches the process.
    does('cut');
    const cut = await reached(one, 5000);
    assert.equal(cut.is, false);
    // Far from the limit, which it waits for when it does not hear of the end.
    assert.ok(cut.took < 4000, `it took ${String(cut.took)} ms`);
    does('pass');
    assert.equal(await inside('adminA', firmOf, one), firmA);
    await one.end();
    assert.deepEqual([await warned(), untaken], [[], []]);
  },
);

/** A database that is asked by this address alone, with no other work on it. */
function databaseAt(connectionString: string): Database {
  const made = openDatabase({ connectionString, tables: declared, connections: 1 });
  opened.push(made);
  return made;
}

/** The address of a port where nobody listens any more. */
async function abandoned(): Promise<string> {
  const gone = createServer();
  await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
  const address = gone.address();
  assert.ok(address !== null && typeof address === 'object');
  await new Promise((resolve) => gone.close(resolve));
  return `postgres://nobody@127.0.0.1:${String(address.port)}/none`;
}

/** Listens, and answers whoever connects with one refusal: a code and a message. */
async function refusing(t: TestContext, code: string, message: string): Promise<string> {
  const near = new Set<Socket>();
  const refuser = createServer((socket) => {
    near.add(socket);
    socket.on('error', () => undefined);
    socket.once('data', () => {
      const said = Buffer.from(`SFATAL\0C${code}\0M${message}\0\0`);
      const head = Buffer.alloc(5);
      head.write('E');
      head.writeInt32BE(said.length + 4, 1);
      socket.end(Buffer.concat([head, said]));
    });
  });
  await new Promise<void>((resolve) => refuser.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of near) socket.destroy();
    refuser.close();
  });
  const address = refuser.address();
  assert.ok(address !== null && typeof address === 'object');
  return `postgres://nobody@127.0.0.1:${String(address.port)}/none`;
}

test('reach: the code of an error is passed on, and anything else is unknown [NFR-SEC-09]', () => {
  for (const code of [
    ...['ECONNREFUSED', 'ENOTFOUND', 'ENOENT', 'ETIMEDOUT', 'EAI_AGAIN', '28000', '08P01'],
    ...['DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'E2', 'A'.repeat(40)],
  ]) {
    assert.equal(whyOf(Object.assign(new Error('of the host'), { code })), code);
  }
  for (const code of [
    'no user "somebody" at 192.0.2.7, port 5432',
    ...['', 'E', 'A'.repeat(41), 'econnrefused', 'ECONNREFUSED\n', 'ECONN REFUSED', '/etc/ca.crt'],
    ...[42, 28000, { code: 'ENOENT' }, ['ENOENT'], null, undefined, true],
  ]) {
    assert.equal(whyOf(Object.assign(new Error('ENOENT'), { code })), 'unknown', inspect(code));
  }
  for (const thrown of [new Error('ECONNREFUSED'), 'ENOENT', null, undefined, 7, {}]) {
    assert.equal(whyOf(thrown), 'unknown', inspect(thrown));
  }
});

test(
  'reach: it says that the database answers, or why it does not [NFR-AVL, NFR-OPS]',
  patience,
  async (t) => {
    const there = databaseAt(pooler.url(name, 'rcm_application'));
    assert.deepEqual(await there.reach(5000), { reached: true });

    const away = databaseAt(await abandoned());
    assert.deepEqual(await away.reach(5000), { reached: false, why: 'ECONNREFUSED' });

    // A role the pooler lets in nowhere.
    const stranger = databaseAt(pooler.url(name, 'rcm_migration'));
    assert.deepEqual(await stranger.reach(5000), { reached: false, why: '08P01' });

    const file = join(import.meta.dirname, 'no-such-folder', 'no-such.crt');
    const query = `?sslmode=verify-full&sslrootcert=${encodeURIComponent(file)}`;
    const uncertified = databaseAt(`${pooler.url(name, 'rcm_application')}${query}`);
    assert.deepEqual(await uncertified.reach(5000), { reached: false, why: 'ENOENT' });

    // A label longer than any name can have, so that no other computer is asked for it.
    const nowhere = databaseAt(`postgres://nobody@${'a'.repeat(64)}.invalid:5432/none`);
    const answer = await nowhere.reach(5000);
    assert.ok(!answer.reached);
    assert.match(answer.why, /^[A-Z0-9_]{2,40}$/);

    for (const [code, why] of [
      ['28000', '28000'],
      ['a long text, of 192.0.2.7', 'unknown'],
      ['', 'unknown'],
    ] as const) {
      const refused = databaseAt(await refusing(t, code, 'ENOENT of "somebody" at 192.0.2.7'));
      assert.deepEqual(await refused.reach(5000), { reached: false, why }, code);
    }

    await there.end();
    assert.deepEqual(await there.reach(5000), { reached: false, why: 'unknown' });
    assert.deepEqual([await warned(), untaken], [[], []]);
  },
);

test(
  'reach: late when the limit passed, busy when no connection could be taken [NFR-AVL, NFR-OPS]',
  patience,
  async (t) => {
    const { to, does, held } = await relay(t);
    const one = databaseAt(to);
    does('mute');
    // Its one place is taken by a connection that is never let in, and nobody has that one:
    // the second waits for the database as the first does.
    const both = [one.reach(200), one.reach(200)];
    for (const answer of both) assert.deepEqual(await answer, { reached: false, why: 'late' });
    await until(() => held() === 0);
    // At the pool's own wait, which here comes before the limit.
    assert.deepEqual(await one.reach(30_000), { reached: false, why: 'late' });
    does('pass');
    assert.deepEqual(await one.reach(5000), { reached: true });
    // A connection that is there and does not answer.
    does('mute');
    assert.deepEqual(await one.reach(200), { reached: false, why: 'late' });
    does('pass');

    const go = Promise.withResolvers<undefined>();
    const begun = Promise.withResolvers<undefined>();
    const work = inside(
      'adminA',
      async (tx) => {
        begun.resolve(undefined);
        await go.promise;
        return firmOf(tx);
      },
      one,
    );
    await begun.promise;
    // Again at both limits.
    assert.deepEqual(await one.reach(200), { reached: false, why: 'busy' });
    assert.deepEqual(await one.reach(30_000), { reached: false, why: 'busy' });
    go.resolve(undefined);
    assert.equal(await work, firmA);
    assert.deepEqual(await one.reach(5000), { reached: true });
    // What was lent was counted down again.
    does('mute');
    assert.deepEqual(await one.reach(200), { reached: false, why: 'late' });
    await until(() => held() === 0);
    assert.deepEqual(await one.reach(200), { reached: false, why: 'late' });
    assert.deepEqual([await warned(), untaken], [[], []]);
  },
);

test('inScope: every statement goes by the extended protocol, unnamed [ADR-031]', () => {
  // The pooler of this file refuses the simple protocol and keeps no named statement, and
  // every test above went through it. What is left to show: the package has one place
  // that sends, and that place states the protocol.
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
  // Nothing of the driver leaves the package: it is imported in two files, and the
  // entry of the package names nothing of it.
  assert.deepEqual(
    sources.filter(([, text]) => text.includes("from 'pg'")).map(([file]) => file),
    ['database.ts', 'single-calls.ts'],
  );
  assert.doesNotMatch(readFileSync(join(folder, 'index.ts'), 'utf8'), /'pg'|\bPool/);
});

// The last test of the file: it takes the server away.
test('inScope: when the server goes away, waiting connections end quietly and a call is "gone" [ADR-041]', async () => {
  const last = database(1);
  assert.equal(await inside('adminA', firmOf, last), firmA);
  // Every database of this file now has a connection that waits. Without a listener of
  // its pool, the end of one would end the process.
  stopServer();
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(
    seen(await refused(last.inScope(tokenOf('adminA'), () => Promise.resolve(1)))),
    'gone null',
  );
});
