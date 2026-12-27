import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { migrationsFolder } from './files.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { addDraft, addReleased, asOwner, type Draft } from './test-support/shipped.ts';

const server = startServer();
let empty: string;
/** The federal holidays of 2027 to 2029, released, and nothing else. */
let shipped: string;
before(async () => {
  empty = await made();
  shipped = await made();
  await asOwner(asMigration(shipped), (client) => addReleased(client, { version: 1 }));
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
const firmLogins = ['rcm_application', 'rcm_emergency'];

/** The number of the version that answers, or null. */
async function answering(
  client: Client,
  factDay: string,
  asOfDay = '2027-06-30',
  table = 'holiday_list',
): Promise<number | null> {
  const { rows } = await client.query<{ version: number | null }>(
    `SELECT (SELECT v.version FROM platform.operator_table_version AS v WHERE v.id = a.id) AS version
       FROM platform.answering_version($1, $2, $3) AS a (id)`,
    [table, factDay, asOfDay],
  );
  assert.equal(rows.length, 1);
  return rows[0]?.version ?? null;
}

interface Answer {
  day: string | null;
  version: string | null;
  is_holiday: boolean | null;
  item_key: string | null;
}
const ask = async (
  client: Client,
  days: (string | null)[] | null,
  asOfDay: string | null = '2027-06-30',
  key: string | null = 'holiday_list',
): Promise<Answer[]> =>
  (
    await client.query<Answer>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, version, is_holiday, item_key
         FROM platform.holiday_day($1, $2::date[], $3)`,
      [key, days, asOfDay],
    )
  ).rows;
const answersOf = async (...asked: Parameters<typeof ask>): Promise<(boolean | null)[]> =>
  (await ask(...asked)).map(({ is_holiday: is }) => is);

/** Work on a database of these versions, each released unless it says `draft`. */
const over = (
  versions: (Draft & { draft?: true })[],
  work: (client: Client, ids: string[]) => Promise<void>,
): Promise<void> =>
  asOwner(asMigration(empty), (client) =>
    inTransaction(client, async () => {
      const ids: string[] = [];
      for (const one of versions) {
        ids.push(await (one.draft ? addDraft(client, one) : addReleased(client, one)));
      }
      await client.query('RESET ROLE');
      await client.query('SET LOCAL ROLE rcm_owner_scope');
      await work(client, ids);
    }),
  );
const year2027: [string, string] = ['2027-01-01', '2027-12-31'];

test('answering version: a draft does not answer [FR-P6-057]', () =>
  over([{ version: 1, draft: true }], async (client) => {
    assert.equal(await answering(client, '2027-07-05'), null);
  }));

test('answering version: it applies from its day on [FR-P6-057]', () =>
  over([{ version: 1, appliesFrom: '2027-03-01' }], async (client) => {
    assert.equal(await answering(client, '2027-07-05', '2027-02-28'), null);
    assert.equal(await answering(client, '2027-07-05', '2027-03-01'), 1);
    // The day of the fact does not decide it.
    assert.equal(await answering(client, '2027-01-01', '2027-03-01'), 1);
  }));

test('answering version: it answers for the days it covers, the first and the last among them [FR-P6-057]', () =>
  over([{ version: 1, covers: year2027 }], async (client) => {
    assert.equal(await answering(client, '2026-12-31'), null);
    assert.equal(await answering(client, '2027-01-01'), 1);
    assert.equal(await answering(client, '2027-12-31'), 1);
    assert.equal(await answering(client, '2028-01-01'), null);
  }));

test('answering version: of two that cover a day the later coverage answers, then the higher version [FR-P6-057]', () =>
  over(
    [
      { version: 1, covers: ['2027-07-01', '2027-12-31'] },
      { version: 2, covers: ['2027-01-01', '2028-12-31'] },
      { version: 3, covers: ['2027-01-01', '2027-12-31'] },
      { version: 4, covers: null },
    ],
    async (client) => {
      assert.equal(await answering(client, '2027-08-01'), 1);
      assert.equal(await answering(client, '2027-06-30'), 3);
      // An older one still answers for what the newer ones do not cover.
      assert.equal(await answering(client, '2028-06-01'), 2);
      // One without days covers every day, and comes last.
      assert.equal(await answering(client, '2029-01-01'), 4);
      assert.equal(await answering(client, '1999-01-01'), 4);
    },
  ));

test('answering version: a day that none covers has no answer, and another table is not asked [FR-P6-057]', () =>
  over([{ version: 1 }], async (client) => {
    assert.equal(await answering(client, '2030-01-01'), null);
    assert.equal(await answering(client, '2026-12-31'), null);
    assert.equal(await answering(client, '2027-07-05', '2027-06-30', 'code_list'), null);
    const { rows } = await client.query<{ id: string | null }>(
      `SELECT platform.answering_version('holiday_list', NULL, '2027-06-30') AS id
       UNION ALL SELECT platform.answering_version('holiday_list', '2027-07-05', NULL)
       UNION ALL SELECT platform.answering_version(NULL, '2027-07-05', '2027-06-30')`,
    );
    assert.deepEqual(rows, [{ id: null }, { id: null }, { id: null }]);
  }));

test('answering version: no day has no answer, though a version covers every day [FR-P6-057]', () =>
  over([{ version: 1, covers: null }], async (client) => {
    const { rows } = await client.query<{ id: string | null }>(
      "SELECT platform.answering_version('holiday_list', NULL, '2027-06-30') AS id",
    );
    assert.deepEqual(rows, [{ id: null }]);
  }));

test('answering version: a later release changes no answer of an earlier one for its days [FR-P6-057]', () =>
  over(
    [
      { version: 1, covers: ['2027-01-01', '2029-12-31'] },
      { version: 2, covers: ['2028-01-01', '2030-12-31'], appliesFrom: '2028-01-01' },
    ],
    async (client) => {
      assert.equal(await answering(client, '2027-07-05', '2028-06-01'), 1);
      assert.equal(await answering(client, '2028-07-04', '2028-06-01'), 2);
      // As of a day before the second applied, the first is still the answer.
      assert.equal(await answering(client, '2028-07-04', '2027-12-31'), 1);
    },
  ));

test('holiday day: yes, no, and unknown for a year without a list [FR-B11-072, ST-B11-09]', async () => {
  for (const login of firmLogins) {
    await connected(server.url(shipped, login), async (client) => {
      const answers = await ask(client, [
        '2027-07-05', // Monday: the day on which the fourth is observed.
        '2027-07-04',
        '2027-12-31', // Friday: of the list of 2028.
        '2027-06-18',
        '2028-02-29',
        '2029-12-25',
        '2030-07-04',
        '2026-12-25',
        '2027-07-05',
      ]);
      assert.deepEqual(
        answers.map(({ day, is_holiday: is, item_key: key }) => [day, is, key]),
        [
          ['2027-07-05', true, 'year_2027'],
          ['2027-07-04', false, 'year_2027'],
          // The list that holds it, not that of its own year.
          ['2027-12-31', true, 'year_2028'],
          ['2027-06-18', true, 'year_2027'],
          ['2028-02-29', false, 'year_2028'],
          ['2029-12-25', true, 'year_2029'],
          ['2030-07-04', null, null],
          ['2026-12-25', null, null],
          // Asked twice, answered twice.
          ['2027-07-05', true, 'year_2027'],
        ],
      );
      const id = server.sql(shipped, 'SELECT id FROM platform.operator_table_version');
      assert.deepEqual(
        answers.map(({ version }) => version),
        [id, id, id, id, id, id, null, null, id],
      );
    });
  }
});

test('holiday day: a year without a list is unknown, though the version covers it [ST-B11-09]', () =>
  over(
    [
      {
        version: 1,
        covers: null,
        lists: [
          { year: 2027, days: ['2027-07-05', '2027-12-24'] },
          { year: 2029, days: ['2028-12-29', '2029-07-04'] },
        ],
      },
    ],
    async (client, [id]) => {
      assert.deepEqual(await ask(client, ['2028-07-04', '2028-12-29', '2027-07-06']), [
        { day: '2028-07-04', version: id, is_holiday: null, item_key: null },
        // Whatever the year of the list that holds it.
        { day: '2028-12-29', version: id, is_holiday: true, item_key: 'year_2029' },
        { day: '2027-07-06', version: id, is_holiday: false, item_key: 'year_2027' },
      ]);
    },
  ));

test('holiday day: the last day of a year is unknown without the list of the next [ST-B11-09]', () =>
  over(
    [
      {
        version: 1,
        covers: null,
        lists: [
          { year: 2026, days: ['2026-12-25'] },
          { year: 2027, days: ['2027-12-24'] },
          { year: 2031, days: ['2031-12-31'] },
        ],
      },
    ],
    async (client) => {
      // 1 January 2028 is a Saturday, so 31 December 2027 is a holiday nobody has listed.
      assert.deepEqual(
        await answersOf(client, [
          '2027-12-31',
          '2027-12-30',
          '2027-11-30',
          '2027-01-31',
          // The next year has a list, and it does not hold this day.
          '2026-12-31',
          // Its own list holds it.
          '2031-12-31',
          // The next year has one, its own has none.
          '2025-12-31',
        ]),
        [null, false, false, false, false, true, null],
      );
    },
  ));

test('holiday day: the item of an answer is the list that gives it, once for each day [FR-B11-072]', () =>
  over(
    [
      {
        version: 1,
        covers: null,
        lists: [
          { year: 2028, key: 'next', days: ['2027-12-31', '2028-07-04'] },
          { year: 2027, key: 'own', days: ['2027-12-31'] },
        ],
      },
    ],
    async (client) => {
      const keys = (
        await ask(client, ['2027-12-31', '2027-12-30', '2028-12-31', '2028-12-30'])
      ).map(({ is_holiday: is, item_key: key }) => [is, key]);
      assert.deepEqual(keys, [
        // Two lists hold it: that of its own year is named.
        [true, 'own'],
        [false, 'own'],
        // Its year has a list and it is unknown all the same: no item is named.
        [null, null],
        [false, 'next'],
      ]);
    },
  ));

test('holiday day: only the lists of the answering version are asked [FR-B11-072]', () =>
  over(
    [
      {
        version: 1,
        covers: year2027,
        lists: [
          { year: 2027, days: ['2027-07-05'] },
          { year: 2028, days: ['2028-07-04'] },
        ],
      },
      { version: 2, covers: year2027, lists: [{ year: 2027, days: ['2027-07-06'] }] },
      { version: 3, covers: year2027, draft: true, lists: [{ year: 2027, days: ['2027-07-07'] }] },
    ],
    async (client, [, second]) => {
      assert.deepEqual(await ask(client, ['2027-07-05', '2027-07-06', '2027-07-07']), [
        { day: '2027-07-05', version: second, is_holiday: false, item_key: 'year_2027' },
        { day: '2027-07-06', version: second, is_holiday: true, item_key: 'year_2027' },
        { day: '2027-07-07', version: second, is_holiday: false, item_key: 'year_2027' },
      ]);
      // The list of 2028 is of the other version, so it does not make this day a "no".
      assert.deepEqual(await answersOf(client, ['2027-12-31']), [null]);
    },
  ));

test('holiday day: nothing asked, nothing there, and more than ten years at once [FR-B11-072]', async () => {
  const day = (n: number): string =>
    new Date(Date.UTC(2027, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
  const days = Array.from({ length: 3661 }, (_, n) => day(n));
  await connected(server.url(shipped, 'rcm_application'), async (client) => {
    assert.deepEqual(await ask(client, []), []);
    assert.deepEqual(await ask(client, null), []);
    assert.deepEqual(await ask(client, [null]), [
      { day: null, version: null, is_holiday: null, item_key: null },
    ]);
    const most = await ask(client, days.slice(0, 3660));
    assert.equal(most.length, 3660);
    // Three lists of eleven days, and ten years end long after the last of them.
    assert.equal(most.filter(({ is_holiday: is }) => is).length, 33);
    assert.deepEqual(
      most.map(({ day: one }) => one),
      days.slice(0, 3660),
    );
    await assert.rejects(ask(client, days), { code: '54000' });
    // A key that is no table is told as a version that is not there is.
    assert.deepEqual(await ask(client, ['2027-07-05'], '2027-06-30', 'nowhere'), [
      { day: '2027-07-05', version: null, is_holiday: null, item_key: null },
    ]);
    assert.deepEqual(await answersOf(client, ['2027-07-05'], null), [null]);
    assert.deepEqual(await answersOf(client, ['2027-07-05'], '2027-06-30', null), [null]);
  });
  await connected(server.url(empty, 'rcm_application'), async (client) => {
    assert.deepEqual(await ask(client, ['2027-07-05']), [
      { day: '2027-07-05', version: null, is_holiday: null, item_key: null },
    ]);
  });
});

test('holiday day: a firm learns nothing of a draft, and reads no table [ADR-049]', async () => {
  const database = await made();
  const asked = (login: string): Promise<unknown[]> =>
    connected(server.url(database, login), async (client) => [
      await ask(client, ['2027-07-05', '2030-07-05']),
      (
        await client.query(
          "SELECT platform.answering_version('holiday_list', '2027-07-05', '2027-07-05') AS id",
        )
      ).rows,
    ]);
  for (const login of firmLogins) {
    const before = await asked(login);
    await asOwner(asMigration(database), (client) =>
      addDraft(client, { version: login === 'rcm_application' ? 1 : 2 }),
    );
    assert.deepEqual(await asked(login), before);
    await connected(server.url(database, login), (client) =>
      inTransaction(client, async () => {
        for (const table of [
          'operator_table',
          'operator_table_version',
          'holiday_list',
          'holiday_list_day',
        ]) {
          assert.equal(await attempt(client, `SELECT FROM platform.${table}`), '42501', table);
        }
      }),
    );
  }
});

test('holiday day: no setting of the session changes an answer [ADR-038]', async () => {
  const days = ['2027-07-04', '2027-07-05', '2027-12-31', '2028-01-01'];
  await connected(server.url(shipped, 'rcm_application'), async (client) => {
    const answers = await ask(client, days);
    for (const setting of [
      "timezone = 'Pacific/Kiritimati'",
      "timezone = 'Pacific/Pago_Pago'",
      "datestyle = 'SQL, DMY'",
      // Names that a caller could put in front of the real ones.
      'search_path = pg_temp, pg_catalog',
    ]) {
      await client.query(`SET ${setting}`);
      assert.deepEqual(await ask(client, days), answers, setting);
    }
  });
});

test('holiday day: the check of the catalogue reports another body or caller [ADR-041]', async () => {
  const database = await made();
  assert.deepEqual(await catalogueDifferences(server.url(database)), []);
  server.sql(
    database,
    `SET ROLE rcm_owner_scope;
     GRANT EXECUTE ON FUNCTION platform.holiday_day(text, date[], date) TO rcm_migration;
     CREATE OR REPLACE FUNCTION platform.answering_version(list_key text, fact_day date, as_of_day date)
       RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
       RETURN NULL::uuid;`,
  );
  assert.deepEqual(await catalogueDifferences(server.url(database)), [
    'platform.answering_version(text,date,date): its definition is not the one in function-bodies.json',
    'platform.holiday_day(text,date[],date): rcm_migration may execute it, and functions.ts does not say so',
  ]);
});
