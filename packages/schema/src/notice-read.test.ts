import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import {
  kinds as scopeKinds,
  migrationsSql,
  openerSql,
  opens,
  origins,
  type Stated,
} from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const owner = 'rcm_owner_notice';
const notPermitted = '42501';
const wrongPage = '22023';
const wrongBefore = '22023 notice_before';
const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB] = [uuid('0a'), uuid('0b')];
const [p1, p2, pB] = [uuid('a1'), uuid('a2'), uuid('b1')];
/** Two readers of the first firm, one of the second, and one of the first for the many rows. */
const [reader, other, readerB, many] = [uuid('c1'), uuid('c2'), uuid('d1'), uuid('c3')];

let database: string;
const sql = (text: string): string => server.sql(database, text);
const lines = (text: string): string[] => sql(text).split('\n').filter(Boolean);
before(() => {
  database = server.createDatabase();
  sql(renderBootstrap(owners, logins));
  sql(migrationsSql);
  sql(openerSql);
  sql(
    `GRANT EXECUTE ON FUNCTION platform.scope_open_for_test TO rcm_job_normal;
     INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
       ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
     INSERT INTO identity.practice (id, firm_id, state) VALUES
       ('${p1}', '${firmA}', 'active'), ('${p2}', '${firmA}', 'active'), ('${pB}', '${firmB}', 'active');
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES
       ${[reader, other, many].map((id) => `('${id}', '${firmA}', 'firm_user', 'active')`).join(', ')},
       ('${readerB}', '${firmB}', 'firm_user', 'active');`,
  );
});
beforeEach(() => {
  sql('DELETE FROM notice.delivery; DELETE FROM notice.notification');
});

const ofReader: Stated = { firm: firmA, account: reader };
const ofOther: Stated = { firm: firmA, account: other };
const ofReaderB: Stated = { firm: firmB, account: readerB };

let key = 0;
interface Told {
  to?: string;
  firm?: string;
  practice?: string;
  /** How long ago, as an interval. */
  ago?: string;
  kind?: string;
}
/** Writes a notice for one reader as the superuser, and gives its delivery. */
function tell({ to = reader, firm = firmA, practice, ago = '0', kind = 'NT-09' }: Told = {}) {
  key += 1;
  const [id = ''] = lines(
    `WITH n AS (
       INSERT INTO notice.notification
         (firm_id, practice_id, kind_code, subject_type, subject_id, event_count, event_date, source_key, raised_at)
       VALUES ('${firm}', ${practice === undefined ? 'NULL' : `'${practice}'`}, '${kind}', 'account', '${to}', 2,
               '2027-03-09', 'key ${String(key)}', clock_timestamp() - interval '${ago}')
       RETURNING id, firm_id, raised_at)
     INSERT INTO notice.delivery (firm_id, notification_id, account_id, rule_no, queued_at)
     SELECT firm_id, id, '${to}', 1, raised_at FROM n RETURNING id`,
  );
  return id;
}

const asSuperuser = <T>(work: (db: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), work);
const asPeople = <T>(work: (db: Client) => Promise<T>, login = 'rcm_application'): Promise<T> =>
  connected(server.url(database, login), work);

interface Row {
  id: string;
  kind_code: string;
  event_count: number;
  day: string | null;
  raised_at: Date;
  opened_at: Date | null;
}
/** One statement in a transaction of its own under the scope: its rows, or why there are none. */
async function called<T extends object>(
  login: Client,
  stated: Stated | null,
  text: string,
  values: unknown[],
): Promise<T[] | string> {
  await login.query('BEGIN');
  try {
    if (stated !== null) await login.query(opens(stated));
    const { rows } = await login.query<T>(text, values);
    await login.query('COMMIT');
    return rows;
  } catch (error) {
    await login.query('ROLLBACK');
    const { code, constraint } = error as DatabaseError;
    return [code, constraint].filter((word) => word !== undefined).join(' ');
  }
}
const listText = 'SELECT *, event_date::text AS day FROM platform.notices_of_self($1, $2)';
const countText = 'SELECT platform.notices_unopened_of_self() AS answer';
const openText = 'SELECT platform.notice_open_of_self($1) AS answer';

async function listed(
  login: Client,
  stated: Stated | null = ofReader,
  { before = null, page = 50 }: { before?: string | null; page?: number | null } = {},
): Promise<string[] | string> {
  const rows = await called<Row>(login, stated, listText, [before, page]);
  return typeof rows === 'string' ? rows : rows.map(({ id }) => id);
}
async function answered(
  login: Client,
  stated: Stated | null,
  text: string,
  values: unknown[] = [],
): Promise<unknown> {
  const rows = await called<{ answer: unknown }>(login, stated, text, values);
  return typeof rows === 'string' ? rows : rows[0]?.answer;
}
const unopened = (login: Client, stated: Stated | null = ofReader): Promise<unknown> =>
  answered(login, stated, countText);
const open = (login: Client, id: string | null, stated: Stated | null = ofReader) =>
  answered(login, stated, openText, [id]);

/** Every delivery as it stands, to say that nothing was written. */
const standing = (): string[] =>
  lines(`SELECT concat_ws('|', id, state, version, opened_at) FROM notice.delivery ORDER BY id`);

test('notices of self: a reader gets what was told to them, newest first, with what its words need [FR-P5-002, FR-P5-003, SR-P5-08, LD-230]', async () => {
  const old = tell({ ago: '2 days', kind: 'NT-04' });
  const [theirs, abroad] = [tell({ to: other }), tell({ to: readerB, firm: firmB })];
  const young = tell({ ago: '1 day' });
  await asPeople(async (login) => {
    const rows = await called<Row>(login, ofReader, listText, [null, 50]);
    assert.ok(typeof rows !== 'string');
    assert.deepEqual(
      rows.map(({ raised_at: at, day, ...row }) => {
        assert.ok(at instanceof Date);
        const { id, kind_code, event_count, opened_at } = row;
        return { id, kind_code, event_count, day, opened_at };
      }),
      [
        { id: young, kind_code: 'NT-09', event_count: 2, day: '2027-03-09', opened_at: null },
        { id: old, kind_code: 'NT-04', event_count: 2, day: '2027-03-09', opened_at: null },
      ],
    );
    assert.deepEqual(await listed(login, ofOther), [theirs]);
    assert.deepEqual(await listed(login, ofReaderB), [abroad]);
    assert.deepEqual([await unopened(login), await unopened(login, ofOther)], [2, 1]);
    assert.equal(await unopened(login, ofReaderB), 1);
  });
});

test('notices of self: pages neither repeat nor lose a row when a notice arrives between two of them, nor where two are of one moment [FR-P5-002, LD-230]', async () => {
  const told = Array.from({ length: 60 }, (_, at) => tell({ ago: `${String(at + 1)} minutes` }));
  // The 19th to the 22nd, over the end of the first page, came at one moment: the later identifier first.
  const same = told.slice(18, 22);
  sql(
    `UPDATE notice.delivery SET queued_at = now() - interval '19 minutes' WHERE id IN (${same.map((id) => `'${id}'`).join(', ')})`,
  );
  const wanted = [...told.slice(0, 18), ...[...same].sort().reverse(), ...told.slice(22)];
  await asPeople(async (login) => {
    const seen: string[] = [];
    let before: string | null = null;
    for (const size of [20, 20, 20, 0]) {
      const page = await listed(login, ofReader, { before, page: 20 });
      assert.ok(typeof page !== 'string');
      assert.equal(page.length, size);
      seen.push(...page);
      before = page.at(-1) ?? null;
      tell();
    }
    assert.deepEqual(seen, wanted);
    assert.equal((await listed(login, ofReader, { page: 1 })).length, 1);
    assert.equal((await listed(login)).length, 50);
  });
});

test('notices of self: a page of none, of more than 50 and of no number is refused [LD-230]', async () => {
  tell();
  await asPeople(async (login) => {
    for (const page of [0, -1, 51, null]) {
      assert.equal(await listed(login, ofReader, { page }), wrongPage, String(page));
    }
  });
});

test('notices of self: a page before the notice of another reader, of another firm and of nobody is refused in one way [SR-P5-08, FR-P2-001, LD-230]', async () => {
  tell();
  const old = tell({ ago: '91 days' });
  await asPeople(async (login) => {
    for (const before of [tell({ to: other }), tell({ to: readerB, firm: firmB }), uuid('ff')]) {
      assert.equal(await listed(login, ofReader, { before }), wrongBefore);
    }
    // One of the reader that is shown no more, between two pages, ends the list and is no mistake.
    assert.deepEqual(await listed(login, ofReader, { before: old }), []);
  });
});

test('notices of self: what is older than 90 days is in neither the list nor the counter [FR-P5-015, ST-P5-06, LD-230]', async () => {
  const kept = tell({ ago: '89 days 23 hours 59 minutes' });
  tell({ ago: '90 days 1 minute' });
  await asPeople(async (login) => {
    assert.deepEqual(await listed(login), [kept]);
    assert.equal(await unopened(login), 1);
  });
});

test('notice_open_of_self: opened once, with its time and a raised version, and the counter falls by one [FR-P5-002, ST-P5-13, LD-230]', async () => {
  const [one, two] = [tell({ ago: '1 hour' }), tell()];
  await asPeople(async (login) => {
    assert.equal(await unopened(login), 2);
    assert.equal(await open(login, one), one);
    const once = standing();
    assert.deepEqual(
      lines(
        `SELECT concat_ws('|', id, state, version, opened_at BETWEEN now() - interval '1 minute' AND now())
           FROM notice.delivery ORDER BY queued_at`,
      ),
      [`${one}|opened|2|t`, `${two}|listed|1`],
    );
    assert.equal(await unopened(login), 1);
    // Again changes nothing, and is answered as the first time.
    assert.equal(await open(login, one), one);
    assert.deepEqual(standing(), once);
    assert.equal(await unopened(login), 1);
    // An opened one stays in the list.
    const rows = await called<Row>(login, ofReader, listText, [null, 50]);
    assert.ok(typeof rows !== 'string');
    assert.deepEqual(
      rows.map(({ id, opened_at: at }) => [id, at instanceof Date]),
      [
        [two, false],
        [one, true],
      ],
    );
  });
});

test('notice_open_of_self: the notice of another reader, of another firm and of nobody are one answer, and nothing is written [SR-P5-08, FR-P2-001, LD-230]', async () => {
  tell();
  const ids = [tell({ to: other }), tell({ to: readerB, firm: firmB }), uuid('ff'), null];
  const were = standing();
  await asPeople(async (login) => {
    for (const id of ids) assert.equal(await open(login, id), null, String(id));
  });
  assert.deepEqual(standing(), were);
});

test('notice_open_of_self: two tabs that open one notice at once both get it, and it is opened once, 20 times [LD-230, ADR-055]', async () => {
  await asPeople((left) =>
    asPeople(async (right) => {
      // The login ends a wait for a lock after 300 ms, which a slow machine can take to a commit.
      for (const login of [left, right]) await login.query("SET lock_timeout = '10s'");
      for (let round = 0; round < 20; round += 1) {
        const id = tell();
        assert.deepEqual(await Promise.all([left, right].map((login) => open(login, id))), [
          id,
          id,
        ]);
        assert.equal(sql(`SELECT version FROM notice.delivery WHERE id = '${id}'`), '2');
      }
    }),
  );
});

test('notices of self: a notice of a practice is there while the scope holds the practice, in the list and in the counter [SR-P5-08, FR-P5-003, LD-230]', async () => {
  const ofFirm = tell({ ago: '3 hours' });
  const of1 = tell({ practice: p1, ago: '2 hours' });
  const of2 = tell({ practice: p2, ago: '1 hour' });
  await asPeople(async (login) => {
    for (const [rights, wanted] of [
      [{}, [ofFirm]],
      [{ practices: [p1] }, [of1, ofFirm]],
      [{ practices: [p2] }, [of2, ofFirm]],
      [{ practices: [p1, p2] }, [of2, of1, ofFirm]],
      [{ all: true }, [of2, of1, ofFirm]],
      // Taken away again.
      [{}, [ofFirm]],
    ] as [Partial<Stated>, string[]][]) {
      const stated = { ...ofReader, ...rights };
      assert.deepEqual(await listed(login, stated), wanted, JSON.stringify(rights));
      assert.equal(await unopened(login, stated), wanted.length, JSON.stringify(rights));
    }
  });
});

test('notices of self: a person of the staff asks, and no other scope and no scope does [SR-P2-010, ADR-002, LD-230]', async () => {
  const id = tell();
  const each = async (login: Client, stated: Stated | null): Promise<unknown[]> => [
    await listed(login, stated),
    await unopened(login, stated),
    await open(login, id, stated),
  ];
  const refused = Array(3).fill(notPermitted);
  await asPeople(async (login) => {
    assert.deepEqual(await each(login, null), refused);
    for (const kind of scopeKinds) {
      for (const origin of origins) {
        const said = await each(login, { ...ofReader, kind, origin });
        const may = kind === 'staff' && origin === 'person';
        assert.deepEqual(said, may ? [[id], 1, id] : refused, `${kind} ${origin}`);
      }
    }
  });
  await asPeople(async (login) => {
    const ofJob: Stated = { ...ofReader, kind: 'job', purpose: 'file.check' };
    for (const stated of [ofJob, ofReader]) assert.deepEqual(await each(login, stated), refused);
  }, 'rcm_job_normal');
});

test('notices of self: no caller names the reader, and the application alone calls the three [SR-P5-08, ADR-003, LD-230]', () => {
  const path = 'search_path=pg_catalog, pg_temp';
  const door = `${owner}|rcm_application`;
  assert.deepEqual(
    lines(
      `SELECT concat_ws('|', p.proname, pg_get_function_arguments(p.oid), pg_get_function_result(p.oid), p.prosecdef,
                p.provolatile::text, array_to_string(p.proconfig, ' '),
                p.proowner::regrole::text,
                (SELECT string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text)
                   FROM aclexplode(p.proacl) AS a WHERE a.grantee <> p.proowner))
         FROM pg_proc AS p
        WHERE p.proowner = '${owner}'::regrole AND p.proname <> 'notice_raise' ORDER BY p.proname`,
    ),
    [
      `notice_open_of_self|delivery uuid|uuid|t|v|${path}|${door}`,
      `notice_scope_checked||void|f|s|${path}|${owner}`,
      `notices_of_self|before uuid, page integer|TABLE(id uuid, kind_code text, event_count integer, event_date date, raised_at timestamp with time zone, opened_at timestamp with time zone)|t|s|${path}|${door}`,
      `notices_unopened_of_self||integer|t|s|${path}|${door}`,
    ],
  );
});

test('notice tables: their owner opens a delivery of the firm of the scope and changes nothing else of it [FR-P2-001, ADR-002, ADR-003]', async () => {
  const [ofA, ofB] = [tell(), tell({ to: readerB, firm: firmB })];
  const opened = (id: string): string =>
    `UPDATE notice.delivery SET state = 'opened', opened_at = now(), version = version + 1 WHERE id = '${id}'`;
  await asSuperuser(async (db) => {
    for (const [stated, counts] of [
      [ofReader, [1, 0]],
      [ofReaderB, [0, 1]],
      [null, [0, 0]],
    ] as const) {
      await inTransaction(db, async () => {
        if (stated !== null) await db.query(opens(stated));
        await db.query(`SET LOCAL ROLE ${owner}`);
        assert.deepEqual([await attempt(db, opened(ofA)), await attempt(db, opened(ofB))], counts);
        for (const column of ['account_id', 'firm_id', 'notification_id', 'queued_at', 'channel']) {
          assert.equal(
            await attempt(db, `UPDATE notice.delivery SET ${column} = ${column}`),
            notPermitted,
            column,
          );
        }
      });
    }
  });
});

test('notices of self: without the wall of the tables the functions themselves keep to the reader and the firm of the scope [FR-P2-001, ADR-002]', async () => {
  const mine = tell();
  const [theirs, abroad] = [tell({ to: other }), tell({ to: readerB, firm: firmB })];
  await asSuperuser(async (db) => {
    // A row that no reference allows: of the reader, and in the other firm.
    await db.query("SET session_replication_role = 'replica'");
    const { rows: stray } = await db.query<{ id: string }>(
      `INSERT INTO notice.delivery (firm_id, notification_id, account_id, rule_no)
       SELECT firm_id, id, '${reader}', 1 FROM notice.notification WHERE firm_id = '${firmB}' RETURNING id`,
    );
    await db.query('RESET session_replication_role');
    const { rows: walls } = await db.query<{ wall: string; stood: string }>(
      `SELECT format('ALTER POLICY %I ON %I.%I USING ', policyname, schemaname, tablename) AS wall, qual AS stood
         FROM pg_policies WHERE roles = '{${owner}}' AND qual IS NOT NULL AND schemaname = 'notice'`,
    );
    assert.equal(walls.length, 3);
    for (const { wall } of walls) await db.query(`${wall}(true)`);
    try {
      await asPeople(async (login) => {
        assert.deepEqual(await listed(login), [mine]);
        assert.equal(await unopened(login), 1);
        for (const id of [theirs, abroad, stray[0]?.id ?? '']) {
          assert.equal(await listed(login, ofReader, { before: id }), wrongBefore);
          assert.equal(await open(login, id), null);
        }
      });
      assert.equal(sql(`SELECT count(*) FROM notice.delivery WHERE state = 'opened'`), '0');
    } finally {
      for (const { wall, stood } of walls) await db.query(`${wall}(${stood})`);
    }
  });
});

/** Writes this many deliveries of one reader at once, all of them so long ago. */
const tellMany = (count: number, to: string, ago = '0'): void => {
  key += 1;
  const its = `many ${String(key)} `;
  sql(
    `INSERT INTO notice.notification (firm_id, kind_code, subject_type, subject_id, event_count, event_date, source_key)
       SELECT '${firmA}', 'NT-09', 'account', '${to}', 1, '2027-03-09', '${its}' || n FROM generate_series(1, ${String(count)}) AS n;
     INSERT INTO notice.delivery (firm_id, notification_id, account_id, rule_no, queued_at)
       SELECT firm_id, id, '${to}', 1, clock_timestamp() - interval '${ago}' FROM notice.notification WHERE source_key LIKE '${its}%';
     VACUUM ANALYZE notice.notification, notice.delivery;`,
  );
};
/**
 * The plans by which one login runs the statements of a function, as PostgreSQL tells them of a
 * run: for each of seven calls, for after five it can take one plan for whatever is asked.
 */
async function plansOf(statement: { text: string; values: unknown[] }): Promise<string[]> {
  return asSuperuser(async (db) => {
    await db.query("LOAD 'auto_explain'");
    await db.query('SET auto_explain.log_min_duration = 0');
    await db.query('SET auto_explain.log_nested_statements = on');
    await db.query('SET auto_explain.log_analyze = on');
    const plans: string[] = [];
    db.on('notice', ({ message = '' }) => {
      if (message.includes('FROM notice.delivery')) plans.push(message);
    });
    for (let round = 0; round < 7; round += 1) {
      await inTransaction(db, async () => {
        await db.query(opens(ofReader));
        await db.query('SET LOCAL ROLE rcm_application');
        await db.query('SET LOCAL client_min_messages = log');
        await db.query(statement);
      });
    }
    assert.equal(plans.length, 7, statement.text);
    return plans;
  });
}
const median = (took: number[]): number =>
  took.sort((a, b) => a - b)[Math.floor(took.length / 2)] ?? 0;
/** How long a call lasts in the database at the median, over this many. */
async function timed(login: Client, text: string, values: unknown[]): Promise<number> {
  const took: number[] = [];
  for (let round = 0; round < 100; round += 1) {
    await login.query('BEGIN');
    await login.query(opens(ofReader));
    const at = performance.now();
    await login.query(text, values);
    took.push(performance.now() - at);
    await login.query('COMMIT');
  }
  return median(took);
}

test('notices of self: beside 10,000 deliveries of others the list and the counter each read their own index once, each under 5 ms [NF-P5-06, LD-230]', async (t) => {
  tellMany(10_000, many);
  assert.equal(
    sql(
      `SELECT pg_get_indexdef(indexrelid) FROM pg_index
        WHERE indrelid = 'notice.delivery'::regclass AND NOT indisunique ORDER BY 1`,
    ),
    [
      "CREATE INDEX delivery_of_reader ON notice.delivery USING btree (firm_id, account_id, queued_at DESC, id DESC) WHERE (channel = 'in_app'::text)",
      "CREATE INDEX delivery_unopened ON notice.delivery USING btree (firm_id, account_id, queued_at) WHERE ((channel = 'in_app'::text) AND (state = 'listed'::text))",
    ].join('\n'),
  );
  // How often this transaction began to read the table and each of its indexes.
  const begun = `SELECT c.relname::text AS of, pg_stat_get_xact_numscans(c.oid)::integer AS times
     FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'notice' AND c.relname LIKE 'delivery%' ORDER BY 1`;
  await asSuperuser(async (db) => {
    for (const asked of [
      { text: listText, values: [null, 20], index: 'delivery_of_reader' },
      { text: countText, values: [], index: 'delivery_unopened' },
    ]) {
      const { index, ...statement } = asked;
      await inTransaction(db, async () => {
        await db.query(opens(ofReader));
        const { rows: before } = await db.query<{ of: string; times: number }>(begun);
        await db.query('SET LOCAL ROLE rcm_application');
        await db.query(statement);
        await db.query('RESET ROLE');
        const { rows: after } = await db.query<{ of: string; times: number }>(begun);
        assert.deepEqual(
          after.map(({ of, times }, at) => [of, times - (before[at]?.times ?? 0)]),
          [
            'delivery',
            'delivery_of_reader',
            'delivery_once',
            'delivery_pkey',
            'delivery_unopened',
          ].map((one) => [one, one === index ? 1 : 0]),
          statement.text,
        );
      });
    }
  });
  await asPeople(async (login) => {
    const list = await timed(login, listText, [null, 20]);
    const counter = await timed(login, countText, []);
    t.diagnostic(`an empty list: ${list.toFixed(2)} ms; the counter: ${counter.toFixed(2)} ms`);
    assert.ok(list < 5 && counter < 5, `${String(list)} ms, ${String(counter)} ms`);
  });
});

test('notices of self: of 5,000 unopened the counter is exact and the list is one page [LD-230]', async (t) => {
  tellMany(5000, reader);
  await asPeople(async (login) => {
    assert.equal(await unopened(login), 5000);
    const page = await listed(login, ofReader, { page: 20 });
    assert.equal(page.length, 20);
    assert.equal(await open(login, page[0] ?? ''), page[0]);
    assert.equal(await unopened(login), 4999);
    const list = await timed(login, listText, [page.at(-1), 20]);
    const counter = await timed(login, countText, []);
    t.diagnostic(`a page of 5,000: ${list.toFixed(2)} ms; the counter: ${counter.toFixed(2)} ms`);
  });
});

test('notices of self: what is older than 90 days is passed over by the index and not row by row, however much there is [NF-P5-06, FR-P5-015, LD-230]', async (t) => {
  tellMany(40_000, reader, '91 days');
  for (const statement of [
    { text: listText, values: [null, 20] },
    { text: countText, values: [] },
  ]) {
    for (const plan of await plansOf(statement)) {
      assert.match(plan, /Index Cond: .*queued_at > \(statement_timestamp\(\) - /, plan);
      assert.doesNotMatch(plan, /Seq Scan on delivery|Rows Removed by Filter/, plan);
    }
  }
  await asPeople(async (login) => {
    const list = await timed(login, listText, [null, 20]);
    const counter = await timed(login, countText, []);
    t.diagnostic(
      `beside 40,000 old ones of the reader: ${list.toFixed(2)} ms; the counter: ${counter.toFixed(2)} ms`,
    );
  });
});

test('notices of self: the counter of a reader who holds a large share of the table reads no delivery but by its own index [NF-P5-06, LD-230]', async (t) => {
  tellMany(40_000, reader);
  tellMany(200_000, many);
  for (const plan of await plansOf({ text: countText, values: [] })) {
    assert.equal(plan.match(/ delivery_\w+/g)?.join(), ' delivery_unopened', plan);
    assert.doesNotMatch(plan, /Seq Scan on delivery/, plan);
  }
  await asPeople(async (login) => {
    assert.equal(await unopened(login), 40_000);
    const counter = await timed(login, countText, []);
    t.diagnostic(`the counter of 40,000 unopened of 240,000: ${counter.toFixed(2)} ms`);
  });
});
