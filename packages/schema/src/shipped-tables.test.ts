import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import type { Client } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { migrationsFolder } from './files.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import {
  addDraft,
  addReleased,
  asOwner,
  federal,
  hashOf,
  owner,
  preparer,
  release,
  releaser,
} from './test-support/shipped.ts';

const server = startServer();
let empty: string;
before(async () => {
  empty = await made();
});
after(() => {
  server.stop();
});

async function made(): Promise<string> {
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  return database;
}
const asMigration = (database: string): string => server.url(database, 'rcm_migration');

const version = 'platform.operator_table_version';
const list = 'platform.holiday_list';
const day = 'platform.holiday_list_day';
const four = ['platform.operator_table', version, list, day];
const nowhere = '0193a000-0000-7000-8000-0000000000ff';

const notPermitted = '42501';
const neverTaken = '23001';
const notAllowed = '23514';
const twice = '23505';
const noSuchRow = '23503';
const missing = '23502';
const referred = '0A000';

/** Every row of the four tables, each with the transaction that wrote it. */
const held = (database: string): string =>
  four
    .map((table) =>
      server.sql(database, `SELECT xmin, t::text FROM ${table} AS t ORDER BY t::text`),
    )
    .join('\n');

/** What the owner of tables is told, in one transaction that is undone. */
const tried = (
  database: string,
  work: (
    told: (sql: string, ...values: unknown[]) => Promise<string | number>,
    client: Client,
  ) => Promise<void>,
): Promise<void> =>
  asOwner(asMigration(database), (client) =>
    inTransaction(client, () =>
      work((text, ...values) => attempt(client, { text, values }), client),
    ),
  );

test('shipped tables: a list says which tables the operator ships, one of them now [FR-P6-057]', () => {
  assert.equal(
    server.sql(empty, 'SELECT code, milestone, review_months FROM platform.operator_table'),
    'holiday_list|1|12',
  );
});

test('shipped tables: a version, a list and a day take a right row and no other [FR-P6-057]', async () => {
  await tried(empty, async (told, client) => {
    const right = {
      operator_table: 'holiday_list',
      version: 1,
      owner,
      source: 'an invented source',
      applies_from: '2027-01-01',
      covers_from: '2027-01-01',
      covers_to: '2027-12-31',
      prepared_by: preparer,
      state: 'draft',
    };
    const add = (more: object): Promise<string | number> => {
      const row = { ...right, ...more };
      const names = Object.keys(row);
      return told(
        `INSERT INTO ${version} (${names.join(', ')})
         VALUES (${names.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
        ...Object.values(row),
      );
    };
    const rows: [object, string | number][] = [
      [{}, 1],
      // A number is used once in a table.
      [{}, twice],
      [{ version: 0 }, notAllowed],
      [{ version: 1_000_000 }, 1],
      [{ version: 1_000_001 }, notAllowed],
      [{ version: 2, operator_table: 'code_list' }, noSuchRow],
      [{ version: 2, source: '' }, notAllowed],
      [{ version: 2, source: 'é'.repeat(1000) }, 1],
      [{ version: 3, source: 'é'.repeat(1001) }, notAllowed],
      [{ version: 3, applies_from: null }, missing],
      [{ version: 3, applies_from: 'infinity' }, notAllowed],
      [{ version: 3, covers_to: null }, notAllowed],
      [{ version: 3, covers_from: null }, notAllowed],
      [{ version: 3, covers_from: '2028-01-01' }, notAllowed],
      [{ version: 3, covers_to: 'infinity' }, notAllowed],
      [{ version: 3, covers_from: '-infinity' }, notAllowed],
      // One day is a span of time, and no days at all is every day.
      [{ version: 3, covers_from: '2027-12-31' }, 1],
      [{ version: 4, covers_from: null, covers_to: null }, 1],
      [{ version: 5, owner: null }, missing],
      [{ version: 5, prepared_by: null }, missing],
      [{ version: 5, state: 'superseded' }, neverTaken],
      // Nothing begins as released: the release looks at the content first.
      [{ version: 5, state: 'released', released_by: releaser, released_at: 'now' }, neverTaken],
      [{ version: 5, released_by: releaser }, notAllowed],
      [{ version: 5, released_at: 'now' }, notAllowed],
    ];
    for (const [row, answer] of rows) assert.equal(await add(row), answer, JSON.stringify(row));

    const { rows: found } = await client.query<{ id: string }>(
      `SELECT id FROM ${version} WHERE version = 1`,
    );
    const id = found[0]?.id;
    const addList = (key: string | null, year: number, of = id): Promise<string | number> =>
      told(
        `INSERT INTO ${list} (operator_table_version, item_key, year) VALUES ($1, $2, $3)`,
        of,
        key,
        year,
      );
    assert.equal(await addList('a'.repeat(120), 2027), 1);
    assert.equal(await addList('a'.repeat(121), 2028), notAllowed);
    assert.equal(await addList('year 2028', 2028), notAllowed);
    assert.equal(await addList('year_2028\n', 2028), notAllowed);
    assert.equal(await addList('', 2028), notAllowed);
    assert.equal(await addList(null, 2028), missing);
    // A year once, and a key once, in one version.
    assert.equal(await addList('again', 2027), twice);
    assert.equal(await addList('a'.repeat(120), 2028), twice);
    assert.equal(await addList('early', 1999), notAllowed);
    assert.equal(await addList('late', 2101), notAllowed);
    assert.equal(await addList('first', 2000), 1);
    assert.equal(await addList('last', 2100), 1);
    assert.equal(await addList('none', 2028, nowhere), neverTaken);

    const { rows: lists } = await client.query<{ id: string }>(
      `SELECT id FROM ${list} WHERE year = 2027`,
    );
    const addDay = (observed: string, of = lists[0]?.id): Promise<string | number> =>
      told(`INSERT INTO ${day} (holiday_list, observed_on) VALUES ($1, $2)`, of, observed);
    assert.equal(await addDay('2027-07-05'), 1);
    assert.equal(await addDay('2027-07-05'), twice);
    assert.equal(await addDay('infinity'), notAllowed);
    assert.equal(await addDay('2027-07-05', nowhere), neverTaken);
  });
});

test('shipped tables: the rows of holidays stand under a version of the holidays only [FR-P6-057]', async () => {
  await tried(empty, async (told, client) => {
    await client.query(
      `INSERT INTO platform.operator_table (code, milestone, source, review_months, used_by)
       VALUES ('sample_list', 1, 'invented', 12, 'a test')`,
    );
    const id = await addDraft(client, { table: 'sample_list', version: 1, lists: [] });
    assert.equal(
      await told(
        `INSERT INTO ${list} (operator_table_version, item_key, year) VALUES ($1, 'year_2027', 2027)`,
        id,
      ),
      neverTaken,
    );
  });
});

test('shipped tables: a version is a draft or released, whoever writes it [FR-P6-057]', async () => {
  await connected(server.url(empty), (client) =>
    inTransaction(client, async () => {
      const add = (state: string): Promise<string | number> =>
        attempt(
          client,
          `INSERT INTO ${version} (operator_table, version, owner, source, applies_from, prepared_by, state)
           VALUES ('holiday_list', 1, '${owner}', 'invented', '2027-01-01', '${preparer}', '${state}')`,
        );
      assert.equal(await add('superseded'), notAllowed);
      assert.equal(await add('draft'), 1);
    }),
  );
});

/** The hash of a version, written out by hand: what its rows are, in their one order. */
const vectorText = [
  'operator table version 1',
  'table holiday_list',
  'version 7',
  'owner 0193a000-0000-7000-8000-000000000001',
  // In bytes: two characters of three bytes and a line break of one.
  'source 7:祝\n日',
  'applies_from 2027-01-01',
  'covers_from 2027-01-01',
  'covers_to 2028-12-31',
  'list 2027 year_2027',
  'day 2027-01-01',
  'day 2027-07-05',
  'list 2028 year_2028',
  'day 2027-12-31',
  'day 2028-02-29',
  '',
].join('\n');

test('shipped tables: the hash of a version is that of its rows in one order [ADR-049]', async () => {
  const expected = createHash('sha256').update(vectorText).digest('hex');
  assert.equal(expected, 'd1175aa3aeeec8c63ac8ae8d030209442642a9277f5ed8391b7db7c1d71d4783');
  await tried(empty, async (_told, client) => {
    // Added in another order than the one of the hash, and under any setting of the session.
    await client.query("SET LOCAL datestyle = 'German'; SET LOCAL timezone = 'Asia/Karachi'");
    const id = await addDraft(client, {
      version: 7,
      source: '祝\n日',
      appliesFrom: '2027-01-01',
      covers: ['2027-01-01', '2028-12-31'],
      lists: [
        { year: 2028, days: ['2028-02-29', '2027-12-31'] },
        { year: 2027, days: ['2027-07-05', '2027-01-01'] },
      ],
    });
    assert.equal(await hashOf(client, id), expected);
    const bare = await addDraft(client, { version: 8, covers: null, lists: [] });
    assert.equal(
      await hashOf(client, bare),
      createHash('sha256')
        .update(
          'operator table version 1\ntable holiday_list\nversion 8\nowner 0193a000-0000-7000-8000-000000000001\nsource 18:an invented source\napplies_from 2026-12-01\ncovers_from -\ncovers_to -\n',
        )
        .digest('hex'),
    );
  });
});

test('shipped tables: a second person releases exactly what was seen, once [SR-B11-09, FR-P6-058]', async () => {
  const database = await made();
  await asOwner(asMigration(database), async (client) => {
    const id = await addDraft(client, { version: 1 });
    const seen = await hashOf(client, id);
    const drafted = held(database);
    assert.equal(await release(client, 2, releaser, seen), 'not_found');
    assert.equal(await release(client, 1, preparer, seen), 'same_person');
    assert.equal(await release(client, 1, null, seen), 'same_person');
    assert.equal(await release(client, 1, releaser, null), 'other_content');
    assert.equal(await release(client, 1, releaser, seen.toUpperCase()), 'other_content');
    assert.equal(await release(client, 1, releaser, '0'.repeat(64)), 'other_content');
    assert.equal(held(database), drafted);

    // A day that came between the look and the release.
    await inTransaction(client, async () => {
      await client.query(
        `INSERT INTO ${day} SELECT l.id, '2027-07-06' FROM ${list} AS l WHERE l.year = 2027`,
      );
      assert.equal(await release(client, 1, releaser, seen), 'other_content');
    });

    const { rows: at } = await client.query<{ t: string }>('SELECT clock_timestamp()::text AS t');
    assert.equal(await release(client, 1, releaser, seen), 'released');
    const { rows } = await client.query(
      `SELECT state, released_by, prepared_by, released_at BETWEEN $1 AND clock_timestamp() AS now
         FROM ${version}`,
      [at[0]?.t],
    );
    assert.deepEqual(rows, [
      { state: 'released', released_by: releaser, prepared_by: preparer, now: true },
    ]);
    const released = held(database);
    assert.equal(await release(client, 1, releaser, seen), 'not_draft');
    assert.equal(await release(client, 1, owner, seen), 'not_draft');
    assert.equal(held(database), released);
  });
});

test('shipped tables: a version without a list, or with a list of no day, is not released [ST-B11-09]', async () => {
  await tried(empty, async (_told, client) => {
    const none = await addDraft(client, { version: 1, lists: [] });
    const [first] = federal;
    assert.ok(first);
    const hollow = await addDraft(client, { version: 2, lists: [first, { year: 2028, days: [] }] });
    for (const [number, id] of [
      [1, none],
      [2, hollow],
    ] as const) {
      const seen = await hashOf(client, id);
      assert.equal(await release(client, number, releaser, seen), 'empty');
      // Who asks is judged before the content, and the content before its hash.
      assert.equal(await release(client, number, preparer, seen), 'same_person');
      assert.equal(await release(client, number, releaser, null), 'empty');
    }
    const { rows } = await client.query(`SELECT FROM ${version} WHERE state = 'released'`);
    assert.equal(rows.length, 0);
    // What another version lacks is not held against a whole one.
    const whole = await addDraft(client, { version: 3 });
    assert.equal(await release(client, 3, releaser, await hashOf(client, whole)), 'released');
  });
});

test('shipped tables: a release is of one version of one table [SR-B11-09]', async () => {
  await tried(empty, async (_told, client) => {
    await client.query(
      `INSERT INTO platform.operator_table (code, milestone, source, review_months, used_by)
       VALUES ('sample_list', 1, 'invented', 12, 'a test')`,
    );
    await addDraft(client, { table: 'sample_list', version: 1, lists: [] });
    assert.equal(await release(client, 1, releaser, '0'.repeat(64)), 'not_found');
    const id = await addDraft(client, { version: 1 });
    await addDraft(client, { version: 2 });
    assert.equal(await release(client, 1, releaser, await hashOf(client, id)), 'released');
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM ${version} WHERE state = 'released'`,
    );
    assert.deepEqual(rows, [{ id }]);
  });
});

test('shipped tables: a release and a row that is added wait for each other [ADR-049]', async () => {
  const database = await made();
  const url = asMigration(database);
  /** Until the other connection waits for a lock: what it then answers, it answers after it. */
  const waiting = async (): Promise<void> => {
    const deadline = Date.now() + 1500;
    const asked =
      "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
    while (server.sql(database, asked) !== '1') {
      assert.ok(Date.now() < deadline, 'nothing waits');
      await pause(10);
    }
  };
  await asOwner(url, (one) =>
    asOwner(url, async (other) => {
      const id = await addDraft(one, { version: 1 });
      const seen = await hashOf(one, id);
      const add = `INSERT INTO ${day} SELECT l.id, '2027-07-06' FROM ${list} AS l
                    WHERE l.year = 2027 AND l.operator_table_version = '${id}'`;
      const began = async (client: Client, sql: string): Promise<void> => {
        await client.query('BEGIN');
        await client.query(sql);
      };
      // The row first: the release waits, and judges what is there after it.
      await began(one, add);
      const late = release(other, 1, releaser, seen);
      await waiting();
      await one.query('COMMIT');
      assert.equal(await late, 'other_content');

      const next = await addDraft(one, { version: 2 });
      const nextSeen = await hashOf(one, next);
      await began(one, add.replace(id, next));
      const after = release(other, 2, releaser, nextSeen);
      await waiting();
      await one.query('ROLLBACK');
      assert.equal(await after, 'released');

      // The release first: the row waits, and is of a released version.
      await one.query('BEGIN');
      assert.equal(await release(one, 1, releaser, await hashOf(one, id)), 'released');
      const refused = assert.rejects(other.query(add.replace('07-06', '07-07')), {
        code: neverTaken,
      });
      await waiting();
      await one.query('COMMIT');
      await refused;
    }),
  );
});

test('shipped tables: of a version only its release can change [ADR-049, FR-P6-057]', async () => {
  const database = await made();
  await asOwner(asMigration(database), async (client) => {
    await addReleased(client, { version: 1 });
    await addDraft(client, { version: 2 });
  });
  const ids = (n: number): string => `(SELECT id FROM ${version} WHERE version = ${String(n)})`;
  const lists = (n: number, year = 2027): string =>
    `(SELECT id FROM ${list} WHERE operator_table_version = ${ids(n)} AND year = ${String(year)})`;
  const releasing = "state = 'released'";
  const refused = [
    ...[1, 2].flatMap((n) => [
      ...[
        "source = 'another'",
        'version = 9',
        `owner = '${releaser}'`,
        `prepared_by = '${owner}'`,
        "applies_from = '2020-01-01'",
        "covers_from = '2026-01-01'",
        "covers_to = '2035-12-31'",
        'covers_from = NULL, covers_to = NULL',
        "last_reviewed_on = '2027-01-01'",
        `change_request = '${nowhere}'`,
        `id = '${nowhere}'`,
        'source = source',
      ].map((set) => `UPDATE ${version} SET ${set} WHERE version = ${String(n)}`),
      `DELETE FROM ${version} WHERE version = ${String(n)}`,
      `UPDATE ${list} SET year = 2031 WHERE id = ${lists(n)}`,
      `UPDATE ${list} SET item_key = 'another' WHERE id = ${lists(n)}`,
      `UPDATE ${list} SET year = year WHERE id = ${lists(n)}`,
      `DELETE FROM ${list} WHERE id = ${lists(n)}`,
      `UPDATE ${day} SET observed_on = '2027-07-06'
        WHERE holiday_list = ${lists(n)} AND observed_on = '2027-07-05'`,
      `DELETE FROM ${day} WHERE holiday_list = ${lists(n)}`,
    ]),
    // A released version goes nowhere, and no release changes more than the release.
    `UPDATE ${version} SET state = 'draft', released_by = NULL, released_at = NULL WHERE version = 1`,
    `UPDATE ${version} SET released_by = '${owner}' WHERE version = 1`,
    `UPDATE ${version} SET released_at = '2020-01-01' WHERE version = 1`,
    `UPDATE ${version} SET ${releasing}, released_by = '${releaser}', source = 'another' WHERE version = 2`,
    `UPDATE ${version} SET ${releasing}, released_by = '${preparer}', prepared_by = '${releaser}' WHERE version = 2`,
    `UPDATE ${version} SET released_by = '${releaser}' WHERE version = 2`,
    // A row of a released version, by each way in.
    `INSERT INTO ${day} VALUES (${lists(1)}, '2027-07-06')`,
    `INSERT INTO ${list} (operator_table_version, item_key, year) VALUES (${ids(1)}, 'year_2030', 2030)`,
    `UPDATE ${list} SET operator_table_version = ${ids(1)} WHERE id = ${lists(2)}`,
    `UPDATE ${day} SET holiday_list = ${lists(1)} WHERE holiday_list = ${lists(2, 2029)}`,
    `INSERT INTO ${day} VALUES (${lists(1)}, '2027-07-05')
     ON CONFLICT (holiday_list, observed_on) DO UPDATE SET observed_on = '2027-07-06'`,
    `INSERT INTO ${version} (operator_table, version, owner, source, applies_from, prepared_by, state)
     VALUES ('holiday_list', 1, '${owner}', 'another', '2027-01-01', '${preparer}', 'draft')
     ON CONFLICT (operator_table, version) DO UPDATE SET source = EXCLUDED.source`,
    `MERGE INTO ${day} AS d USING (VALUES (1)) AS g (n) ON d.holiday_list = ${lists(1)}
     WHEN MATCHED THEN DELETE`,
    `MERGE INTO ${day} AS d USING (SELECT ${lists(1)} AS id) AS g ON d.holiday_list = g.id
        AND d.observed_on = '2027-07-06'
     WHEN NOT MATCHED THEN INSERT VALUES (g.id, '2027-07-06')`,
    `MERGE INTO ${version} AS v USING (VALUES (1)) AS g (n) ON v.version = g.n
     WHEN MATCHED THEN UPDATE SET source = 'another'`,
    `TRUNCATE ${day}`,
    `TRUNCATE ${day} CASCADE`,
    `TRUNCATE ${list} CASCADE`,
    `TRUNCATE ${version} CASCADE`,
    `TRUNCATE ${version}, ${list}, ${day}`,
    'TRUNCATE platform.operator_table CASCADE',
  ];
  const before = held(database);
  // The login that takes the step, and a superuser that puts its own rights down.
  for (const url of [asMigration(database), server.url(database)]) {
    await asOwner(url, (client) =>
      inTransaction(client, async () => {
        for (const sql of refused) assert.equal(await attempt(client, sql), neverTaken, sql);
        // PostgreSQL says so itself: another table refers to these.
        for (const table of [version, list]) {
          assert.equal(await attempt(client, `TRUNCATE ${table}`), referred, table);
        }
        // The rules of a release hold for a plain statement too.
        const state = `UPDATE ${version} SET ${releasing}`;
        assert.equal(await attempt(client, `${state} WHERE version = 2`), notAllowed);
        assert.equal(
          await attempt(client, `${state}, released_by = '${preparer}' WHERE version = 2`),
          notAllowed,
        );
        // A draft still takes rows.
        assert.equal(
          await attempt(client, `INSERT INTO ${day} VALUES (${lists(2)}, '2027-07-06')`),
          1,
        );
        // The time is the clock's, whatever is stated.
        assert.equal(
          await attempt(
            client,
            `${state}, released_by = '${releaser}', released_at = '2020-01-01' WHERE version = 2`,
          ),
          1,
        );
        const { rows } = await client.query(
          `SELECT released_at > now() - interval '1 hour' AS now FROM ${version} WHERE version = 2`,
        );
        assert.deepEqual(rows, [{ now: true }]);
      }),
    );
  }
  assert.equal(held(database), before);
  // A superuser who means it may repair a row.
  await connected(server.url(database), (client) =>
    inTransaction(client, async () => {
      for (const sql of [
        `UPDATE ${version} SET source = 'repaired' WHERE version = 1`,
        `DELETE FROM ${day} WHERE holiday_list = ${lists(1)} AND observed_on = '2027-07-05'`,
        `INSERT INTO ${day} VALUES (${lists(1)}, '2027-07-06')`,
      ]) {
        assert.equal(await attempt(client, sql), 1, sql);
      }
    }),
  );
});

test('shipped tables: no login holds a right on them, nor may it release [ADR-049, SR-P2-037]', async () => {
  const statements = [
    ...four.flatMap((table) => [
      `SELECT FROM ${table}`,
      `INSERT INTO ${table} DEFAULT VALUES`,
      `DELETE FROM ${table}`,
      `TRUNCATE ${table}`,
    ]),
    `UPDATE ${version} SET state = 'released'`,
    `UPDATE ${list} SET year = 2027`,
    `UPDATE ${day} SET observed_on = '2027-01-01'`,
    `SELECT platform.operator_table_version_hash('${nowhere}')`,
    `SELECT platform.operator_table_release('holiday_list', 1, '${releaser}', '')`,
  ];
  for (const login of ['rcm_application', 'rcm_emergency', 'rcm_migration']) {
    await connected(server.url(empty, login), (client) =>
      inTransaction(client, async () => {
        await client.query('SET TRANSACTION READ WRITE');
        for (const sql of statements) {
          assert.equal(await attempt(client, sql), notPermitted, `${login}: ${sql}`);
        }
      }),
    );
  }
});

test('shipped tables: the check of the catalogue reports what opens them [ADR-041]', async () => {
  const database = await made();
  const after = async (statements: string): Promise<string[]> => {
    server.sql(database, `SET ROLE rcm_owner_tables;\n${statements}`);
    return await catalogueDifferences(server.url(database));
  };
  assert.deepEqual(await after('SELECT 1'), []);
  const guards: [string, string, string][] = [
    [version, 'version_only_released', 'version_never_emptied'],
    [list, 'list_kept', 'list_never_emptied'],
    [day, 'day_kept', 'day_never_emptied'],
  ];
  for (const [table, row, whole] of guards) {
    assert.deepEqual(
      await after(`ALTER TABLE ${table} DISABLE TRIGGER USER`),
      [
        `${table}: the trigger ${row} is switched off`,
        `${table}: the trigger ${whole} is switched off`,
      ].sort(),
    );
    assert.deepEqual(await after(`ALTER TABLE ${table} ENABLE TRIGGER USER`), []);
  }
  // The stated limit: with its trigger off, the owner changes a released day.
  await asOwner(asMigration(database), (client) => addReleased(client, { version: 1 }));
  const changed = await asOwner(asMigration(database), (client) =>
    inTransaction(client, async () => {
      await client.query(`ALTER TABLE ${day} DISABLE TRIGGER day_kept`);
      return await attempt(client, `DELETE FROM ${day} WHERE observed_on = '2027-07-05'`);
    }),
  );
  assert.equal(changed, 1);

  assert.deepEqual(await after(`DROP TRIGGER day_kept ON ${day}`), [
    `${day}: the trigger day_kept is declared in tables.ts and not in the database`,
  ]);
  server.sql(
    database,
    `SET ROLE rcm_owner_tables;
     GRANT SELECT ON ${day} TO rcm_application;
     CREATE OR REPLACE FUNCTION platform.holiday_row_kept() RETURNS trigger
       LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS 'BEGIN RETURN NEW; END';`,
  );
  assert.deepEqual(await catalogueDifferences(server.url(database)), [
    'platform.holiday_list_day: rcm_application SELECT is held and not declared',
    `${day}: the trigger day_kept is declared in tables.ts and not in the database`,
    'platform.holiday_row_kept(): its definition is not the one in function-bodies.json',
  ]);
});
