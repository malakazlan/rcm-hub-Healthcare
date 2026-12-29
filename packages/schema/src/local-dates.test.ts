import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { migrationsFolder } from './files.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { migrationsSql, openerSql, opens, type Stated } from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const notPermitted = '42501';
const badArgument = '22023';

/** The seven zones of NFR-RES-17: Eastern, Central, Mountain, Arizona, Pacific, Alaska, Hawaii. */
const zones = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Phoenix',
  'America/Los_Angeles',
  'America/Anchorage',
  'Pacific/Honolulu',
];
const notOfTheList = [
  'UTC',
  'EST',
  'EST5EDT',
  'US/Eastern',
  'America/Puerto_Rico',
  '-05',
  '-05:00',
  'america/new_york',
  'AMERICA/NEW_YORK',
  ' America/New_York',
  'America/New_York ',
  'America/New York',
  '',
];

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [eastern, hawaiian, closed, unscoped] = [uuid('0a'), uuid('0b'), uuid('0c'), uuid('0d')];
const abroad = uuid('c1');

const people = ['rcm_application', 'rcm_emergency'];
const jobs = ['rcm_job_interactive', 'rcm_job_normal', 'rcm_job_bulk'];

/** The first file of this change: a database before it holds none of the files from here on. */
const firstFile = '20261229060000';

let database: string;
/** The same, where the clock of `firm_today` is set by the test. */
let moved: string;
const clock = "current_setting('test.moment')::timestamp with time zone";
before(() => {
  database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  server.sql(database, migrationsSql);
  server.sql(database, openerSql);
  server.sql(
    database,
    `GRANT EXECUTE ON FUNCTION platform.scope_open_for_test TO ${jobs.join(', ')};
     INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
       ('${eastern}', 'active', false, 'America/New_York'),
       ('${hawaiian}', 'suspended_contract', false, 'Pacific/Honolulu'),
       ('${closed}', 'closed', NULL, NULL);`,
  );
  moved = `${database}_moved`;
  server.sql('postgres', `CREATE DATABASE ${moved} TEMPLATE ${database}`);
  // A copy has all but the rights on the database itself.
  server.sql(moved, renderBootstrap(owners, logins));
  const body = server.sql(moved, "SELECT pg_get_functiondef('platform.firm_today'::regproc)");
  assert.equal(body.split('transaction_timestamp()').length, 2, 'it reads the clock once');
  server.sql(moved, body.replace('transaction_timestamp()', clock));
});

/** The work under each of two zones of the session, which must not matter. */
const inEachSession = (
  name: string,
  work: (client: Client, session: string) => Promise<void>,
  role?: string,
): Promise<void> =>
  connected(server.url(name, role), async (client) => {
    for (const session of ['UTC', 'Asia/Tokyo']) {
      await client.query(`SET TimeZone = '${session}'`);
      await work(client, session);
    }
  });

/** What a statement answers in its one column, or the code it is refused with. */
async function answer(client: Client, text: string, values: unknown[] = []): Promise<unknown> {
  try {
    const { rows } = await client.query<{ value: unknown }>(`SELECT ${text} AS value`, values);
    return rows[0]?.value;
  } catch (error) {
    const { code } = error as DatabaseError;
    if (code === undefined) throw error;
    return code;
  }
}

/** An instant as text in UTC, whatever the zone of the session is. */
const inUtc = (instant: string): string =>
  `to_char(${instant} AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US')`;
const dateOf = (client: Client, zone: string | null, at: string | null): Promise<unknown> =>
  answer(client, 'platform.local_date($1, $2)::text', [zone, at]);
const instantOf = (
  client: Client,
  zone: string | null,
  day: string | null,
  at: string | null,
): Promise<unknown> => answer(client, inUtc('platform.local_instant($1, $2, $3)'), [zone, day, at]);

test('firm zone: a firm has one of seven zones, and none only when it is closed [NFR-RES-17, LD-206]', async () => {
  const constraintOf = (statement: string): Promise<string> =>
    connected(server.url(database), (client) =>
      inTransaction(client, async () => {
        try {
          await client.query(statement);
          return 'taken';
        } catch (error) {
          const { code = '', constraint = '' } = error as DatabaseError;
          return `${code} ${constraint}`;
        }
      }),
    );
  const stored = (state: string, zone: string | null): Promise<string> =>
    constraintOf(
      `INSERT INTO identity.firm (state, restricted_administration, time_zone)
       VALUES ('${state}', ${state === 'closed' ? 'NULL' : 'false'}, ${zone === null ? 'NULL' : `'${zone}'`})`,
    );
  for (const zone of zones) assert.equal(await stored('active', zone), 'taken', zone);
  for (const zone of notOfTheList) {
    assert.equal(await stored('active', zone), '23514 firm_time_zone', zone);
    assert.equal(await stored('closed', zone), '23514 firm_time_zone', zone);
  }
  const open = ['setup', 'active', 'suspended_contract', 'suspended_security', 'leaving'];
  for (const state of open) {
    assert.equal(await stored(state, null), '23514 firm_time_zone_while_open', state);
  }
  assert.equal(await stored('closed', null), 'taken');
  assert.equal(await stored('closed', 'America/Denver'), 'taken');
  // No zone is taken for a firm that states none.
  assert.equal(
    await constraintOf(
      "INSERT INTO identity.firm (state, restricted_administration) VALUES ('active', false)",
    ),
    '23514 firm_time_zone_while_open',
  );
  // Closed, then without a zone; open again without one it may not be.
  const close = `UPDATE identity.firm SET state = 'closed', restricted_administration = NULL WHERE id = '${eastern}'`;
  const forget = `UPDATE identity.firm SET time_zone = NULL WHERE id = '${eastern}'`;
  const reopen = `UPDATE identity.firm SET state = 'active', restricted_administration = false WHERE id = '${eastern}'`;
  assert.equal(await constraintOf(`${close}; ${forget}`), 'taken');
  assert.equal(await constraintOf(`${close}; ${reopen}`), 'taken');
  assert.equal(
    await constraintOf(`${close}; ${forget}; ${reopen}`),
    '23514 firm_time_zone_while_open',
  );
  assert.equal(await constraintOf(forget), '23514 firm_time_zone_while_open');
});

test('firm zone: the firms that were there before have the zone of New York after the migration [LD-206]', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'before-'));
  try {
    const isBefore = (file: string): boolean => file < firstFile;
    for (const file of readdirSync(migrationsFolder).filter(isBefore)) {
      cpSync(join(migrationsFolder, file), join(folder, file));
    }
    const exceptions = JSON.parse(
      readFileSync(join(migrationsFolder, 'exceptions.json'), 'utf8'),
    ) as { file: string }[];
    writeFileSync(
      join(folder, 'exceptions.json'),
      JSON.stringify(exceptions.filter(({ file }) => isBefore(file))),
    );
    const earlier = server.createDatabase();
    server.sql(earlier, renderBootstrap(owners, logins));
    const url = server.url(earlier, 'rcm_migration');
    await migrate({ url, folder });
    server.sql(
      earlier,
      `INSERT INTO identity.firm (id, state, restricted_administration)
       VALUES ('${eastern}', 'active', false), ('${closed}', 'closed', NULL)`,
    );
    await migrate({ url, folder: migrationsFolder });
    assert.equal(
      server.sql(earlier, 'SELECT state, time_zone, version FROM identity.firm ORDER BY id'),
      'active|America/New_York|1\nclosed|America/New_York|1',
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('zone data: the database knows the changes of 2027 in each of the seven zones [NFR-RES-17]', async () => {
  // The second at which the clocks change, in UTC, with the hours from UTC before it and at it.
  const changes: [zone: string, at: string, before: number, from: number][] = [
    ['America/New_York', '2027-03-14 07:00:00Z', -5, -4],
    ['America/New_York', '2027-11-07 06:00:00Z', -4, -5],
    ['America/Chicago', '2027-03-14 08:00:00Z', -6, -5],
    ['America/Chicago', '2027-11-07 07:00:00Z', -5, -6],
    ['America/Denver', '2027-03-14 09:00:00Z', -7, -6],
    ['America/Denver', '2027-11-07 08:00:00Z', -6, -7],
    ['America/Phoenix', '2027-03-14 09:00:00Z', -7, -7],
    ['America/Phoenix', '2027-11-07 08:00:00Z', -7, -7],
    ['America/Los_Angeles', '2027-03-14 10:00:00Z', -8, -7],
    ['America/Los_Angeles', '2027-11-07 09:00:00Z', -7, -8],
    ['America/Anchorage', '2027-03-14 11:00:00Z', -9, -8],
    ['America/Anchorage', '2027-11-07 10:00:00Z', -8, -9],
    ['Pacific/Honolulu', '2027-03-14 12:00:00Z', -10, -10],
    ['Pacific/Honolulu', '2027-11-07 12:00:00Z', -10, -10],
  ];
  await inEachSession(database, async (client) => {
    const hours = (instant: string): string =>
      `(extract(epoch FROM (${instant} AT TIME ZONE $1) - (${instant} AT TIME ZONE 'UTC')) / 3600)::integer`;
    for (const [zone, at, earlier, from] of changes) {
      const second = "($2::timestamptz - interval '1 second')";
      assert.equal(await answer(client, hours(second), [zone, at]), earlier, `${zone} ${at}`);
      assert.equal(await answer(client, hours('$2::timestamptz'), [zone, at]), from);
    }
  });
});

/** The instant, in UTC, at which a date begins in a zone. */
const beginnings: [zone: string, day: string, before: string, begins: string][] = [
  ['America/New_York', '2027-03-14', '2027-03-13', '2027-03-14 05:00:00'],
  ['America/New_York', '2027-03-15', '2027-03-14', '2027-03-15 04:00:00'],
  ['America/New_York', '2027-11-07', '2027-11-06', '2027-11-07 04:00:00'],
  ['America/New_York', '2027-11-08', '2027-11-07', '2027-11-08 05:00:00'],
  ['America/New_York', '2028-02-29', '2028-02-28', '2028-02-29 05:00:00'],
  ['America/New_York', '2028-03-01', '2028-02-29', '2028-03-01 05:00:00'],
  ['America/New_York', '2028-01-01', '2027-12-31', '2028-01-01 05:00:00'],
  ['America/Chicago', '2027-03-14', '2027-03-13', '2027-03-14 06:00:00'],
  ['America/Chicago', '2027-03-15', '2027-03-14', '2027-03-15 05:00:00'],
  ['America/Chicago', '2027-11-07', '2027-11-06', '2027-11-07 05:00:00'],
  ['America/Chicago', '2027-11-08', '2027-11-07', '2027-11-08 06:00:00'],
  ['America/Chicago', '2028-01-01', '2027-12-31', '2028-01-01 06:00:00'],
  ['America/Denver', '2027-03-14', '2027-03-13', '2027-03-14 07:00:00'],
  ['America/Denver', '2027-03-15', '2027-03-14', '2027-03-15 06:00:00'],
  ['America/Denver', '2027-11-07', '2027-11-06', '2027-11-07 06:00:00'],
  ['America/Denver', '2027-11-08', '2027-11-07', '2027-11-08 07:00:00'],
  ['America/Denver', '2028-01-01', '2027-12-31', '2028-01-01 07:00:00'],
  // Arizona does not change its clocks.
  ['America/Phoenix', '2027-03-14', '2027-03-13', '2027-03-14 07:00:00'],
  ['America/Phoenix', '2027-03-15', '2027-03-14', '2027-03-15 07:00:00'],
  ['America/Phoenix', '2027-11-07', '2027-11-06', '2027-11-07 07:00:00'],
  ['America/Phoenix', '2027-11-08', '2027-11-07', '2027-11-08 07:00:00'],
  ['America/Phoenix', '2028-01-01', '2027-12-31', '2028-01-01 07:00:00'],
  ['America/Los_Angeles', '2027-03-14', '2027-03-13', '2027-03-14 08:00:00'],
  ['America/Los_Angeles', '2027-03-15', '2027-03-14', '2027-03-15 07:00:00'],
  ['America/Los_Angeles', '2027-11-07', '2027-11-06', '2027-11-07 07:00:00'],
  ['America/Los_Angeles', '2027-11-08', '2027-11-07', '2027-11-08 08:00:00'],
  ['America/Los_Angeles', '2028-01-01', '2027-12-31', '2028-01-01 08:00:00'],
  ['America/Anchorage', '2027-03-14', '2027-03-13', '2027-03-14 09:00:00'],
  ['America/Anchorage', '2027-03-15', '2027-03-14', '2027-03-15 08:00:00'],
  ['America/Anchorage', '2027-11-07', '2027-11-06', '2027-11-07 08:00:00'],
  ['America/Anchorage', '2027-11-08', '2027-11-07', '2027-11-08 09:00:00'],
  ['America/Anchorage', '2028-01-01', '2027-12-31', '2028-01-01 09:00:00'],
  // Hawaii neither.
  ['Pacific/Honolulu', '2027-03-14', '2027-03-13', '2027-03-14 10:00:00'],
  ['Pacific/Honolulu', '2027-03-15', '2027-03-14', '2027-03-15 10:00:00'],
  ['Pacific/Honolulu', '2027-11-07', '2027-11-06', '2027-11-07 10:00:00'],
  ['Pacific/Honolulu', '2027-11-08', '2027-11-07', '2027-11-08 10:00:00'],
  ['Pacific/Honolulu', '2028-02-29', '2028-02-28', '2028-02-29 10:00:00'],
  ['Pacific/Honolulu', '2028-01-01', '2027-12-31', '2028-01-01 10:00:00'],
];

test('local date: an instant falls on the date of its zone, to the second, around both clock changes, a leap day and the end of a year [NFR-RES-17, ADR-038]', async () => {
  // A second before a clock change, and the change itself: the date goes on.
  const atAChange: [zone: string, at: string, day: string][] = [
    ['America/New_York', '2027-03-14 06:59:59Z', '2027-03-14'],
    ['America/New_York', '2027-03-14 07:00:01Z', '2027-03-14'],
    ['America/New_York', '2027-11-07 05:59:59Z', '2027-11-07'],
    ['America/New_York', '2027-11-07 06:00:01Z', '2027-11-07'],
    ['America/Chicago', '2027-03-14 07:59:59Z', '2027-03-14'],
    ['America/Chicago', '2027-03-14 08:00:01Z', '2027-03-14'],
    ['America/Chicago', '2027-11-07 06:59:59Z', '2027-11-07'],
    ['America/Chicago', '2027-11-07 07:00:01Z', '2027-11-07'],
    ['America/Denver', '2027-03-14 08:59:59Z', '2027-03-14'],
    ['America/Denver', '2027-03-14 09:00:01Z', '2027-03-14'],
    ['America/Denver', '2027-11-07 07:59:59Z', '2027-11-07'],
    ['America/Denver', '2027-11-07 08:00:01Z', '2027-11-07'],
    ['America/Phoenix', '2027-03-14 08:59:59Z', '2027-03-14'],
    ['America/Phoenix', '2027-11-07 09:00:01Z', '2027-11-07'],
    ['America/Los_Angeles', '2027-03-14 09:59:59Z', '2027-03-14'],
    ['America/Los_Angeles', '2027-03-14 10:00:01Z', '2027-03-14'],
    ['America/Los_Angeles', '2027-11-07 08:59:59Z', '2027-11-07'],
    ['America/Los_Angeles', '2027-11-07 09:00:01Z', '2027-11-07'],
    ['America/Anchorage', '2027-03-14 10:59:59Z', '2027-03-14'],
    ['America/Anchorage', '2027-03-14 11:00:01Z', '2027-03-14'],
    ['America/Anchorage', '2027-11-07 09:59:59Z', '2027-11-07'],
    ['America/Anchorage', '2027-11-07 10:00:01Z', '2027-11-07'],
    ['Pacific/Honolulu', '2027-03-14 11:59:59Z', '2027-03-14'],
    ['Pacific/Honolulu', '2027-11-07 12:00:01Z', '2027-11-07'],
    // One instant, two dates; and an instant that is stated with an offset of its own.
    ['Pacific/Honolulu', '2027-07-05 07:00:00Z', '2027-07-04'],
    ['America/New_York', '2027-07-05 07:00:00Z', '2027-07-05'],
    ['America/New_York', '2027-07-05 07:00:00+09', '2027-07-04'],
  ];
  await inEachSession(database, async (client, session) => {
    for (const [zone, day, earlier, begins] of beginnings) {
      const said = `${zone} ${day} ${session}`;
      assert.equal(await dateOf(client, zone, `${begins}Z`), day, said);
      const last = "platform.local_date($1, $2::timestamptz - interval '1 second')::text";
      assert.equal(await answer(client, last, [zone, `${begins}Z`]), earlier, said);
    }
    for (const [zone, at, day] of atAChange) {
      assert.equal(await dateOf(client, zone, at), day, `${zone} ${at} ${session}`);
    }
  });
});

test('local instant: a local time that does not exist is one gap later, and of one that comes twice the first [ADR-038, LD-206]', async () => {
  const cases: [zone: string, day: string, at: string, instant: string][] = [
    // Midnight, on every date of the table above.
    ...beginnings.map(([zone, day, , begins]): [string, string, string, string] => [
      zone,
      day,
      '00:00',
      begins,
    ]),
    ['America/New_York', '2027-07-05', '08:15', '2027-07-05 12:15:00'],
    // The gap: 02:30 is not there, and is 03:30 of the summer.
    ['America/New_York', '2027-03-14', '01:59:59', '2027-03-14 06:59:59'],
    ['America/New_York', '2027-03-14', '02:00', '2027-03-14 07:00:00'],
    ['America/New_York', '2027-03-14', '02:30', '2027-03-14 07:30:00'],
    ['America/New_York', '2027-03-14', '03:00', '2027-03-14 07:00:00'],
    ['America/New_York', '2027-03-14', '03:30', '2027-03-14 07:30:00'],
    ['America/Anchorage', '2027-03-14', '02:30', '2027-03-14 11:30:00'],
    ['America/Phoenix', '2027-03-14', '02:30', '2027-03-14 09:30:00'],
    // The hour that comes twice: the first one, which is of the summer.
    ['America/New_York', '2027-11-07', '00:59:59', '2027-11-07 04:59:59'],
    ['America/New_York', '2027-11-07', '01:00', '2027-11-07 05:00:00'],
    ['America/New_York', '2027-11-07', '01:30', '2027-11-07 05:30:00'],
    ['America/New_York', '2027-11-07', '02:00', '2027-11-07 07:00:00'],
    ['America/Chicago', '2027-11-07', '01:30', '2027-11-07 06:30:00'],
    ['America/Denver', '2027-11-07', '01:30', '2027-11-07 07:30:00'],
    ['America/Los_Angeles', '2027-11-07', '01:30', '2027-11-07 08:30:00'],
    ['America/Anchorage', '2027-11-07', '01:30', '2027-11-07 09:30:00'],
    ['Pacific/Honolulu', '2027-11-07', '01:30', '2027-11-07 11:30:00'],
  ];
  await inEachSession(database, async (client, session) => {
    for (const [zone, day, at, instant] of cases) {
      assert.equal(
        await instantOf(client, zone, day, at),
        `${instant}.000000`,
        `${zone} ${day} ${at} ${session}`,
      );
    }
    // A time with a fraction of a second keeps it.
    assert.equal(
      await instantOf(client, 'America/New_York', '2027-11-07', '01:59:59.999999'),
      '2027-11-07 05:59:59.999999',
    );
  });
});

test('local instant: back to a date it is the day it was made of, at every hour of every zone [ADR-038]', async () => {
  await inEachSession(database, async (client) => {
    const { rows } = await client.query<{ made: number; kept: number }>(
      `SELECT count(*)::integer AS made,
              (count(*) FILTER (WHERE platform.local_date(zone, platform.local_instant(zone, day, at)) = day))::integer AS kept
         FROM unnest($1::text[]) AS zone,
              unnest('{2027-03-14,2027-11-07,2028-02-29,2027-12-31,2028-01-01}'::date[]) AS day,
              (SELECT make_time(hour, minute, 0) AS at
                 FROM generate_series(0, 23) AS hour, unnest('{0,30}'::integer[]) AS minute) AS times`,
      [zones],
    );
    assert.deepEqual(rows, [{ made: 7 * 5 * 48, kept: 7 * 5 * 48 }]);
  });
});

test('local dates: a zone outside the seven, a null, a day outside 2000 to 2100 and the time 24:00 are refused [ADR-038, LD-206]', async () => {
  const [zone, at, day] = ['America/New_York', '2027-01-15 12:00:00Z', '2027-01-15'];
  await inEachSession(database, async (client) => {
    for (const other of [...notOfTheList, null]) {
      const said = String(other);
      assert.equal(await dateOf(client, other, at), badArgument, said);
      assert.equal(await instantOf(client, other, day, '08:00'), badArgument, said);
    }
    assert.equal(await dateOf(client, zone, null), badArgument);
    assert.equal(await instantOf(client, zone, null, '08:00'), badArgument);
    assert.equal(await instantOf(client, zone, day, null), badArgument);

    // The range is of the local date.
    assert.equal(await dateOf(client, zone, '2000-01-01 05:00:00Z'), '2000-01-01');
    assert.equal(await dateOf(client, zone, '2101-01-01 04:59:59Z'), '2100-12-31');
    for (const outside of [
      '2000-01-01 04:59:59Z',
      '2101-01-01 05:00:00Z',
      'infinity',
      '-infinity',
      '4714-11-24 00:00:00Z BC',
      '294276-12-31 23:59:59Z',
    ]) {
      assert.equal(await dateOf(client, zone, outside), badArgument, outside);
    }
    assert.equal(
      await instantOf(client, zone, '2000-01-01', '00:00'),
      '2000-01-01 05:00:00.000000',
    );
    assert.equal(
      await instantOf(client, zone, '2100-12-31', '23:00'),
      '2101-01-01 04:00:00.000000',
    );
    for (const outside of ['1999-12-31', '2101-01-01', 'infinity', '-infinity']) {
      assert.equal(await instantOf(client, zone, outside, '08:00'), badArgument, outside);
    }
    assert.equal(await instantOf(client, zone, day, '24:00:00'), badArgument);
  });
});

const staff: Omit<Stated, 'firm'> = { account: abroad, kind: 'staff', origin: 'person' };
const job: Omit<Stated, 'firm'> = { account: abroad, kind: 'job', origin: 'person' };

test('firm dates: today and midnight are those of the firm of the scope, for the staff and for a job, whatever the instant [ADR-038, LD-206]', async () => {
  const today = 'platform.firm_today()::text';
  const callers: [login: string, scope: Omit<Stated, 'firm'>][] = [
    ...people.map((login): [string, Omit<Stated, 'firm'>] => [login, staff]),
    ...jobs.map((login): [string, Omit<Stated, 'firm'>] => [login, job]),
  ];
  for (const [login, scope] of callers) {
    await inEachSession(
      moved,
      async (client) => {
        const under = <T>(firm: string, work: () => Promise<T>): Promise<T> =>
          inTransaction(client, async () => {
            await client.query(opens({ firm, ...scope }));
            return await work();
          });
        const at = (moment: string): Promise<unknown> =>
          client.query("SELECT set_config('test.moment', $1, true)", [moment]);
        // One instant, two firms, two dates, and the midnights of one day.
        const seen = async (): Promise<unknown[]> => {
          await at('2027-07-05 07:00:00Z');
          return [
            await answer(client, today),
            await answer(client, inUtc("platform.firm_midnight('2027-03-15')")),
          ];
        };
        assert.deepEqual(await under(eastern, seen), ['2027-07-05', '2027-03-15 04:00:00.000000']);
        assert.deepEqual(await under(hawaiian, seen), ['2027-07-04', '2027-03-15 10:00:00.000000']);

        // The instant is inside the day, at each hour of days with a clock change and without.
        for (const firm of [eastern, hawaiian]) {
          await under(firm, async () => {
            for (const day of ['2027-03-14', '2027-11-07', '2028-02-29', '2027-12-31']) {
              for (let hour = 0; hour < 24; hour += 1) {
                const moment = `${day} ${String(hour).padStart(2, '0')}:00:00Z`;
                await at(moment);
                const inside = `platform.firm_midnight(platform.firm_today()) <= ${clock}
                  AND ${clock} < platform.firm_midnight(platform.firm_today() + 1)`;
                assert.equal(await answer(client, inside), true, `${login} ${moment}`);
              }
            }
          });
        }
      },
      login,
    );
  }
});

test('firm dates: today is of the time of the transaction, and stays through it [ADR-038]', async () => {
  await inEachSession(
    database,
    async (client) => {
      await inTransaction(client, async () => {
        await client.query(opens({ firm: hawaiian, ...staff }));
        const same = `platform.firm_today() =
          platform.local_date('Pacific/Honolulu', transaction_timestamp())`;
        assert.equal(await answer(client, same), true);
        const first = await answer(client, 'platform.firm_today()::text');
        await client.query('SELECT pg_sleep(0.01)');
        assert.equal(await answer(client, 'platform.firm_today()::text'), first);
      });
    },
    'rcm_application',
  );
});

const firmCalls = ['platform.firm_today()', "platform.firm_midnight('2027-03-15')"];

test('firm dates: without a scope, under a scope of another kind and for a firm without a zone they are refused [ADR-002, ADR-038]', async () => {
  await connected(server.url(database, 'rcm_application'), async (client) => {
    const refusals = (scope: Stated | null): Promise<(string | number)[]> =>
      inTransaction(client, async () => {
        if (scope !== null) await client.query(opens(scope));
        const said = [];
        for (const call of firmCalls) said.push(await attempt(client, `SELECT ${call}`));
        return said;
      });
    const refused = [notPermitted, notPermitted];
    assert.deepEqual(await refusals({ firm: eastern, ...staff }), [1, 1]);
    assert.deepEqual(await refusals(null), refused);
    assert.deepEqual(
      await refusals({ firm: eastern, kind: 'platform', origin: 'platform' }),
      refused,
    );
    // Nobody opens a scope of these kinds yet: a kind that is added is not let through.
    for (const kind of ['portal', 'operator', 'link']) {
      assert.deepEqual(await refusals({ firm: eastern, ...staff, kind }), refused, kind);
    }
    assert.deepEqual(await refusals({ firm: closed, ...staff }), refused);
    assert.deepEqual(await refusals({ firm: unscoped, ...staff }), refused);
    // Under a scope a day that is none is refused as by the function without a firm.
    await inTransaction(client, async () => {
      await client.query(opens({ firm: eastern, ...staff }));
      for (const day of ['NULL', "'1999-12-31'", "'2101-01-01'"]) {
        const call = `SELECT platform.firm_midnight(${day})`;
        assert.equal(await attempt(client, call), badArgument, day);
      }
    });
  });
});

test('firm dates: the queue may execute none of the four, and no login gained a right on the firm [ADR-003, LD-206]', async () => {
  const calls = [
    ...firmCalls,
    "platform.local_date('America/New_York', now())",
    "platform.local_instant('America/New_York', '2027-01-15', '08:00')",
  ];
  await connected(server.url(database, 'rcm_queue'), async (client) => {
    for (const call of calls) assert.equal(await answer(client, call), notPermitted, call);
  });
  for (const login of [...people, ...jobs]) {
    await connected(server.url(database, login), async (client) => {
      for (const call of calls.slice(2)) {
        assert.notEqual(await answer(client, call), notPermitted, `${login} ${call}`);
      }
    });
  }
  // What each role holds on the new column, by any way. The migration login becomes every owner.
  assert.equal(
    server.sql(
      database,
      `SELECT r.rolname, held FROM pg_roles AS r,
              unnest('{SELECT,INSERT,UPDATE,REFERENCES}'::text[]) AS held
        WHERE r.rolname LIKE 'rcm%' AND r.rolname NOT IN ('rcm_owner_tables', 'rcm_migration')
          AND has_column_privilege(r.oid, 'identity.firm', 'time_zone', held)
        ORDER BY 1, 2`,
    ),
    'rcm_application|SELECT\nrcm_owner_scope|SELECT',
  );
});
