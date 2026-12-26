import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import { Client, type DatabaseError } from 'pg';
import { catalogueDifferences } from './check-catalogue.ts';
import { declarationProblems, render } from './generate.ts';
import { migrate } from './migrate.ts';
import { floorOf, monthLockWait, monthOf, monthsFrom, startProfile } from './months.ts';
import { logins } from './roles.ts';
import { tables, type Table } from './tables.ts';
import { firmsSql, samples, sampleSql } from './test-support/samples.ts';
import { openerSql, opens } from './test-support/scope.ts';

const packageFolder = resolve(import.meta.dirname, '..');
const folder = join(packageFolder, 'migrations');

const server = startServer();
after(() => {
  server.stop();
});

/** A table that grows by month. It exists in tests only. */
const event: Table = {
  name: 'sample.event',
  kind: 'fact',
  shape: { by: 'practice' },
  rights: { rcm_application: ['SELECT', 'INSERT'] },
  writableColumns: ['firm_id', 'practice_id', 'note'],
  dataClass: 'C3',
  erase: { with: 'firm' },
  export: true,
  text: { note: 'firm' },
  monthly: { key: 'id' },
};
const all = [...tables, ...samples, event];
const columns = `
  id uuid NOT NULL DEFAULT uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid,
  note text CHECK (note <> ''),
  note_length integer GENERATED ALWAYS AS (length(note)) STORED`;

const january = new Date('2027-01-15T12:00:00Z');
const firm = '0193a000-0000-7000-8000-00000000000a';
const practice = '0193a000-0000-7000-8000-000000000010';
const notPermitted = '42501';
const noSuchMonth = '23514';
const lockNotAvailable = '55P03';

const asOwner = (name: string, statements: string): string =>
  server.sql(name, `SET ROLE rcm_owner_tables;\n${statements}`);

/** A migrated database with the sample tables and the monthly parent, which has no month yet. */
async function database(): Promise<string> {
  const name = server.createDatabase();
  server.sql(name, readFileSync(join(packageFolder, 'bootstrap.sql'), 'utf8'));
  await migrate({ url: server.url(name, 'rcm_migration'), folder, monthsAhead: null });
  server.sql(name, sampleSql);
  server.sql(name, firmsSql(firm));
  asOwner(
    name,
    `CREATE TABLE sample.event (${columns}, PRIMARY KEY (id)) PARTITION BY RANGE (id);
     ${render(event)}`,
  );
  return name;
}

const run = (
  name: string,
  options: { ahead?: number | null; now?: Date; declared?: Table[]; attempts?: number } = {},
  onRetry?: () => void,
): Promise<string[]> =>
  migrate({
    url: server.url(name, 'rcm_migration'),
    folder,
    tables: options.declared ?? all,
    // Left out, the run makes what the start profile says.
    ...(options.ahead === undefined ? {} : { monthsAhead: options.ahead }),
    now: options.now ?? january,
    attempts: options.attempts ?? 1,
    pauseMs: 10,
    ...(onRetry ? { onRetry } : {}),
  });

/** A session of the role, or of the superuser of the test server when none is named. */
async function as<T>(
  role: string | null,
  name: string,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const url = role === null ? server.url(name) : server.url(name, role);
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** The code PostgreSQL gave for refusing the statement, or the number of rows it reached. */
async function outcome(client: Client, statement: string): Promise<string | number> {
  try {
    const result = await client.query(statement);
    return result.rowCount ?? 0;
  } catch (error) {
    return (error as DatabaseError).code ?? 'no code';
  }
}

/** The tables below a parent, each with a number that changes when the table is made again. */
const parts = (name: string, parent = 'sample.event'): Promise<string[]> =>
  as(null, name, async (client) => {
    const { rows } = await client.query<{ part: string }>(
      `SELECT k.relname || ' ' || k.oid AS part
         FROM pg_catalog.pg_inherits h JOIN pg_catalog.pg_class k ON k.oid = h.inhrelid
        WHERE h.inhparent = $1::regclass ORDER BY 1`,
      [parent],
    );
    return rows.map(({ part }) => part);
  });
const names = (found: string[]): string[] => found.map((part) => part.split(' ')[0] ?? '');

/**
 * The lines about the sample. The monthly tables of the product are in the database too,
 * with whatever months the run of a test left them: schema.test.ts asks about those.
 */
const ofTheSample = (found: string[]): string[] =>
  found.filter((line) => !line.startsWith('audit.'));

const differences = (
  name: string,
  months: { now: Date; atLeast: number } | null = { now: january, atLeast: 2 },
  declared = all,
): Promise<string[]> => catalogueDifferences(server.url(name), declared, months).then(ofTheSample);

test('months: a month is a UTC month, named for it and bounded by the smallest id of its first millisecond [ADR-030]', () => {
  const months = monthsFrom(new Date('2026-11-30T23:59:59.999Z'), 2);
  assert.deepEqual(
    months.map(({ label }) => label),
    ['2026_11', '2026_12', '2027_01'],
  );
  const [november, december, first] = months;
  assert.ok(november && december && first);
  assert.equal(november.to, december.from);
  assert.equal(december.to, first.from);
  assert.equal(first.from, '01a2ce8b-d400-0000-0000-000000000000');
  assert.equal(floorOf(new Date('2027-01-01T00:00:00Z')), first.from);
  assert.equal(monthsFrom(january, 0).length, 1);
  for (const count of [-1, 1.5, Number.NaN, 37]) {
    assert.throws(() => monthsFrom(january, count), RangeError, String(count));
  }
  assert.equal(monthsFrom(january, 36).length, 37);
  // A statement queued behind a new month is served before its own wait is over.
  for (const { name, limits } of logins.filter(({ actsAsOwners }) => !actsAsOwners)) {
    assert.ok(limits.lockWait !== null && monthLockWait < limits.lockWait, name);
  }
  // The start profile: three months made ahead, a word when fewer than two are left.
  assert.deepEqual(startProfile, { made: 3, alertBelow: 2 });

  assert.equal(monthOf(december.from, december.to), '2026_12');
  assert.equal(monthOf(november.from, december.to), null, 'two months');
  assert.equal(monthOf(floorOf(new Date('2026-12-01T00:00:00.001Z')), december.to), null);
  assert.equal(monthOf(december.from.replace(/0$/, '1'), december.to), null, 'not a floor');
  assert.equal(monthOf('MINVALUE', december.to), null);
});

test('months: uuid7_floor gives the smallest id of a millisecond; January 2027 starts at its stated value [ADR-030]', async () => {
  const name = await database();
  await as(null, name, async (client) => {
    const floor = async (instant: string): Promise<string> => {
      const { rows } = await client.query<{ floor: string }>(
        'SELECT platform.uuid7_floor($1::timestamptz)::text AS floor',
        [instant],
      );
      return rows[0]?.floor ?? '';
    };
    assert.equal(await floor('2027-01-01T00:00:00Z'), '01a2ce8b-d400-0000-0000-000000000000');
    for (const instant of ['2026-12-25T10:11:12.345Z', '2031-07-01T00:00:00Z']) {
      assert.equal(await floor(instant), floorOf(new Date(instant)), instant);
    }
    // Inside a millisecond it is that millisecond's value, not the next one's.
    assert.equal(await floor('2027-01-01T00:00:00.000999Z'), await floor('2027-01-01T00:00:00Z'));

    const { rows } = await client.query<{ holds: boolean }>(
      `SELECT platform.uuid7_floor(uuid_extract_timestamp(made.id)) <= made.id
              AND made.id < platform.uuid7_floor(uuid_extract_timestamp(made.id) + interval '1 millisecond')
              AS holds
         FROM (SELECT uuidv7() AS id) made`,
    );
    assert.deepEqual(rows, [{ holds: true }]);
  });
  // Nobody but its owner runs it until a later change gives it to a role.
  assert.deepEqual(await differences(name, null), []);
});

test('months: a run makes the declared number ahead; run again it changes nothing [ADR-030]', async () => {
  const name = await database();
  await run(name, { ahead: null });
  assert.deepEqual(await parts(name), [], 'told to make none');

  await run(name);
  const made = await parts(name);
  assert.deepEqual(names(made), [
    'event_2027_01',
    'event_2027_02',
    'event_2027_03',
    'event_2027_04',
  ]);
  assert.equal(made.length, startProfile.made + 1);
  assert.deepEqual(await differences(name), []);
  // The check that spared the attach a read of the month is gone again.
  assert.match(
    server.sql(
      name,
      `SELECT 'checks:' || count(*) FROM pg_constraint
        WHERE conrelid = 'sample.event_2027_01'::regclass AND contype = 'c' AND conislocal`,
    ),
    /checks:0/,
  );

  await run(name);
  assert.deepEqual(await parts(name), made);

  await run(name, { now: new Date('2027-02-01T00:00:00Z') });
  const later = await parts(name);
  assert.deepEqual(later.slice(0, 4), made);
  assert.deepEqual(names(later.slice(4)), ['event_2027_05']);
});

test('months: a runtime role reads the parent and is refused on the monthly table by name [ADR-030]', async () => {
  const name = await database();
  const now = new Date();
  await run(name, { now });
  const [month] = monthsFrom(now, 0);
  assert.ok(month);
  const part = `sample.event_${month.label}`;

  server.sql(name, openerSql);
  await as('rcm_application', name, async (client) => {
    /** Inside the transaction, which goes on after a refusal. */
    const attempt = async (statement: string): Promise<string | number> => {
      await client.query('SAVEPOINT attempt');
      const result = await outcome(client, statement);
      await client.query(typeof result === 'number' ? 'RELEASE attempt' : 'ROLLBACK TO attempt');
      return result;
    };
    await client.query('BEGIN');
    await client.query(opens({ firm, practices: [practice] }));
    const row = `(firm_id, practice_id, note) VALUES ('${firm}', '${practice}', 'seen')`;
    assert.equal(await attempt(`INSERT INTO sample.event ${row}`), 1);
    assert.equal(await attempt('SELECT FROM sample.event'), 1);
    assert.equal(await attempt(`SELECT FROM ${part}`), notPermitted);
    assert.equal(await attempt(`INSERT INTO ${part} ${row}`), notPermitted);
    assert.equal(await attempt(`UPDATE ${part} SET note = 'x'`), notPermitted);
    assert.equal(await attempt(`DELETE FROM ${part}`), notPermitted);
    await client.query('COMMIT');
  });
  // The row is there, and even the owner reads nothing from the month by its name.
  assert.match(server.sql(name, `SELECT 'rows:' || count(*) FROM ${part}`), /rows:1/);
  assert.match(asOwner(name, `SELECT 'rows:' || count(*) FROM ${part}`), /rows:0/);
});

test('months: a runtime role cannot state the id of a row [ADR-030]', async () => {
  const name = await database();
  await run(name, { now: new Date() });
  server.sql(name, openerSql);
  await as('rcm_application', name, async (client) => {
    await client.query('BEGIN');
    await client.query(opens({ firm, all: true }));
    assert.equal(
      await outcome(
        client,
        `INSERT INTO sample.event (id, firm_id) VALUES ('${floorOf(new Date())}', '${firm}')`,
      ),
      notPermitted,
    );
  });

  const stated = (writableColumns: string[] | 'all'): string[] =>
    declarationProblems([{ ...event, writableColumns }]);
  const problem = 'sample.event: its months are divided by id, which only the database writes';
  assert.deepEqual(stated(['id', 'firm_id']), [problem]);
  assert.deepEqual(stated('all'), [problem]);
  assert.deepEqual(declarationProblems([{ ...event, monthly: { key: 'the id' } }]), [
    'sample.event: "the id" is not a plain name',
  ]);
  const long = `sample.${'e'.repeat(56)}`;
  assert.deepEqual(declarationProblems([{ ...event, name: long }]), [
    `${long}: its name leaves no room for the month`,
  ]);
  assert.deepEqual(declarationProblems([{ ...event, name: long.slice(0, -1) }]), []);

  for (const ahead of [-1, 1.5, 400]) {
    await assert.rejects(run(name, { ahead }), RangeError, String(ahead));
    // Also where no table grows by month, so that a wrong number is never taken along.
    await assert.rejects(
      catalogueDifferences(server.url(name), tables, { now: january, atLeast: ahead }),
      RangeError,
    );
  }
  // An unsound declaration stops the run before it reads the database.
  await assert.rejects(
    run(name, { declared: [{ ...event, writableColumns: 'all' }] }),
    /only the database writes/,
  );
});

test('months: a wrong number of months or an unsound declaration stops the run before the first file [ADR-041]', async () => {
  const name = server.createDatabase();
  server.sql(name, readFileSync(join(packageFolder, 'bootstrap.sql'), 'utf8'));
  await assert.rejects(run(name, { ahead: -1 }), RangeError);
  await assert.rejects(
    run(name, { declared: [{ ...event, writableColumns: 'all' }] }),
    /only the database writes/,
  );
  assert.match(
    server.sql(name, `SELECT 'applied:' || count(*) FROM platform.schema_migration`),
    /applied:0/,
  );
});

test('months: a row beyond the last month made is refused, not stored elsewhere [ADR-030]', async () => {
  const name = await database();
  await run(name, { ahead: 1 });
  const [, , march] = monthsFrom(january, 2);
  assert.ok(march);
  await as(null, name, async (client) => {
    const insert = (id: string): Promise<string | number> =>
      outcome(client, `INSERT INTO sample.event (id, firm_id) VALUES ('${id}', '${firm}')`);
    assert.equal(await insert(floorOf(new Date('2027-02-28T23:59:59.999Z'))), 1);
    assert.equal(await insert(march.from), noSuchMonth);
    assert.equal(await insert(floorOf(new Date('2026-12-31T23:59:59.999Z'))), noSuchMonth);
  });
});

test('catalogue: a parent with too few months ahead is reported [ADR-030]', async () => {
  const name = await database();
  assert.deepEqual(await differences(name), ['sample.event: the current month has no table']);
  assert.deepEqual(await differences(name, null), [], 'not asked');

  await run(name, { ahead: 1 });
  assert.deepEqual(await differences(name), ['sample.event: months made ahead: 1; asked: 2']);
  assert.deepEqual(await differences(name, { now: january, atLeast: 1 }), []);
  assert.deepEqual(await differences(name, { now: new Date('2027-02-10T00:00:00Z'), atLeast: 1 }), [
    'sample.event: months made ahead: 0; asked: 1',
  ]);
  assert.deepEqual(await differences(name, { now: new Date('2027-03-01T00:00:00Z'), atLeast: 0 }), [
    'sample.event: the current month has no table',
  ]);
  // A month that is there after a gap does not count.
  await run(name, { ahead: 0, now: new Date('2027-04-01T00:00:00Z') });
  assert.deepEqual(await differences(name), ['sample.event: months made ahead: 1; asked: 2']);
});

test('catalogue: asked nothing else, it counts from today and asks what the start profile says [ADR-030]', async () => {
  const name = await database();
  const today = (): Promise<string[]> =>
    catalogueDifferences(server.url(name), all).then(ofTheSample);
  const { alertBelow } = startProfile;
  assert.deepEqual(await today(), ['sample.event: the current month has no table']);
  await run(name, { ahead: alertBelow - 1, now: new Date() });
  assert.deepEqual(await today(), [
    `sample.event: months made ahead: ${String(alertBelow - 1)}; asked: ${String(alertBelow)}`,
  ]);
  await run(name, { ahead: alertBelow, now: new Date() });
  assert.deepEqual(await today(), []);
});

test('catalogue: a second unique index on a monthly parent is reported [ADR-030]', async () => {
  const name = await database();
  await run(name);
  asOwner(name, 'CREATE UNIQUE INDEX event_twice ON sample.event (firm_id, id);');
  assert.deepEqual(await differences(name), [
    'sample.event: has 2 unique indexes; a monthly table has one',
  ]);
});

test('catalogue: a default part, a part that is not one month or not named for it, and a parent that is not divided by its key are reported [ADR-030]', async () => {
  const name = await database();
  await run(name);
  const [september, october, november, december] = monthsFrom(new Date('2027-09-01T00:00:00Z'), 3);
  assert.ok(september && october && november && december);
  const closed = (part: string): string =>
    `ALTER TABLE ${part} ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;`;
  const byFirm: Table = { ...event, name: 'sample.by_firm' };
  const plain: Table = { ...event, name: 'sample.plain' };
  const divided: Table = { ...event, name: 'sample.divided' };
  delete divided.monthly;
  asOwner(
    name,
    `CREATE TABLE sample.event_rest PARTITION OF sample.event DEFAULT;
     ${closed('sample.event_rest')}
     CREATE TABLE sample.event_2027_09 PARTITION OF sample.event
       FOR VALUES FROM ('${september.from}') TO ('${october.to}');
     ${closed('sample.event_2027_09')}
     CREATE TABLE sample.event_late PARTITION OF sample.event
       FOR VALUES FROM ('${december.from}') TO ('${december.to}');
     ${closed('sample.event_late')}
     CREATE TABLE sample.event_2027_11 PARTITION OF sample.event
       FOR VALUES FROM ('${november.from}') TO ('${november.to}') PARTITION BY RANGE (id);
     ${closed('sample.event_2027_11')}
     CREATE TABLE sample.by_firm (${columns}) PARTITION BY RANGE (firm_id);
     ${render(byFirm)}
     CREATE TABLE sample.plain (${columns}, PRIMARY KEY (id));
     ${render(plain)}
     CREATE TABLE sample.divided (${columns}, PRIMARY KEY (id)) PARTITION BY RANGE (id);
     ${render(divided)}`,
  );
  assert.deepEqual(await differences(name, undefined, [...all, byFirm, plain, divided]), [
    'sample.by_firm: is declared monthly and is not divided by ranges of id',
    'sample.divided: is divided into parts and is not declared monthly',
    'sample.event: has a default part, so a row with no month would be stored',
    'sample.event: the part event_2027_09 does not hold one month',
    'sample.event: the part event_late holds the month 2027_12 and is not named for it',
    'sample.event_2027_11: is a part of a table and is divided again',
    'sample.plain: is declared monthly and is not divided by ranges of id',
  ]);
});

/** Resolves once a session of the database waits for a lock. */
async function someoneWaits(client: Client): Promise<void> {
  for (;;) {
    const { rowCount } = await client.query('SELECT FROM pg_catalog.pg_locks WHERE NOT granted');
    if (rowCount) return;
    await pause(20);
  }
}

test('months: a month that meets a held lock gives up sooner than a screen would, and is made when tried again [NFR-RES-09]', async () => {
  const name = await database();
  const holder = new Client({ connectionString: server.url(name) });
  await holder.connect();
  try {
    await holder.query('BEGIN; LOCK TABLE sample.event IN ACCESS EXCLUSIVE MODE');
    const gaveUp = run(name).then(
      () => 'made',
      (error: unknown) => (error as DatabaseError).code,
    );
    // The lock is given back a second after the run began to wait: a run that waited as
    // long as a migration file may would get it, and this one has given up long before.
    await someoneWaits(holder);
    await pause(1000);
    await holder.query('ROLLBACK');
    assert.equal(await gaveUp, lockNotAvailable);
    assert.deepEqual(await parts(name), [], 'nothing of a month that gave up stays');

    await holder.query('BEGIN; LOCK TABLE sample.event IN ACCESS EXCLUSIVE MODE');
    let retries = 0;
    await run(name, { attempts: 2 }, () => {
      retries += 1;
      void holder.query('ROLLBACK');
    });
    assert.equal(retries, 1);
    assert.equal((await parts(name)).length, 4);
  } finally {
    await holder.end();
  }
});

test('months: a parent with keys to and from other tables gets them on every month, each month in its own transaction [ADR-030]', async () => {
  const name = await database();
  const paid: Table = { ...event, name: 'sample.paid' };
  asOwner(
    name,
    `CREATE TABLE sample.payer (id uuid PRIMARY KEY);
     CREATE TABLE sample.paid (${columns}, payer_id uuid REFERENCES sample.payer, PRIMARY KEY (id))
       PARTITION BY RANGE (id);
     CREATE TABLE sample.receipt (id uuid PRIMARY KEY, paid_id uuid REFERENCES sample.paid);`,
  );
  const writer = new Client({ connectionString: server.url(name) });
  await writer.connect();
  try {
    // A writer of the table the parent refers to holds the first month back. The months
    // before it would stay if there were any: here the first one fails and none is made.
    await writer.query(`BEGIN; INSERT INTO sample.payer VALUES ('${firm}')`);
    await assert.rejects(run(name, { declared: [paid] }), { code: lockNotAvailable });
    assert.deepEqual(await parts(name, 'sample.paid'), []);
    await writer.query('COMMIT');

    await run(name, { declared: [paid], ahead: 1 });
    // The second month meets the writer: the first one is made and stays.
    await writer.query(`BEGIN; INSERT INTO sample.payer VALUES ('${practice}')`);
    await assert.rejects(run(name, { declared: [paid], ahead: 2 }), { code: lockNotAvailable });
    await writer.query('COMMIT');
    await run(name, { declared: [paid], ahead: 2 });
    assert.deepEqual(names(await parts(name, 'sample.paid')), [
      'paid_2027_01',
      'paid_2027_02',
      'paid_2027_03',
    ]);
    const { rows } = await writer.query<{ keys: number }>(
      `SELECT count(*)::integer AS keys FROM pg_catalog.pg_constraint
        WHERE contype = 'f' AND 'sample.paid_2027_03'::regclass IN (conrelid, confrelid)`,
    );
    // To the payer, to the firm, and from the receipt.
    assert.deepEqual(rows, [{ keys: 3 }]);
  } finally {
    await writer.end();
  }
});

test('months: a month that is half detached is reported and stops the run [ADR-030]', async () => {
  const name = await database();
  await run(name);
  const reader = new Client({ connectionString: server.url(name) });
  const detacher = new Client({ connectionString: server.url(name) });
  await Promise.all([reader.connect(), detacher.connect()]);
  try {
    await reader.query('BEGIN; SELECT FROM sample.event');
    await detacher.query(`SET lock_timeout = '300ms'`);
    assert.equal(
      await outcome(
        detacher,
        'ALTER TABLE sample.event DETACH PARTITION sample.event_2027_02 CONCURRENTLY',
      ),
      lockNotAvailable,
    );
    await reader.query('ROLLBACK');
  } finally {
    await Promise.all([reader.end(), detacher.end()]);
  }
  // It still stands below the parent and takes no row: February is not a month that is made.
  assert.deepEqual(await differences(name), [
    'sample.event: months made ahead: 0; asked: 2',
    'sample.event: the part event_2027_02 is half detached',
    // PostgreSQL states the range of a part it is detaching as a check of the part.
    'sample.event_2027_02: has the check event_2027_02_id_check of its own',
  ]);
  await assert.rejects(run(name), /sample\.event: the part event_2027_02 is half detached/);
});

test('catalogue: a month has nothing of its own: no index, policy, check or other schema; an index that is not whole is reported [ADR-030]', async () => {
  const name = await database();
  await run(name);
  asOwner(
    name,
    `CREATE UNIQUE INDEX leak ON sample.event_2027_01 (note);
     CREATE POLICY open ON sample.event_2027_02 USING (true);
     ALTER TABLE sample.event_2027_03 ADD CONSTRAINT never CHECK (false);
     CREATE SCHEMA aside;
     ALTER TABLE sample.event_2027_04 SET SCHEMA aside;
     CREATE INDEX half ON ONLY sample.event (note);`,
  );
  assert.deepEqual(await differences(name), [
    'aside.event_2027_04: is in another schema than sample.event',
    'sample.event: the index half is not valid',
    'sample.event_2027_01: the index leak is on this part only',
    'sample.event_2027_02: has the policy open of its own',
    'sample.event_2027_03: has the check never of its own',
  ]);

  // A unique index of the parent that is not whole is not the one a monthly table has.
  asOwner(
    name,
    `DROP INDEX sample.leak, sample.half;
     DROP POLICY open ON sample.event_2027_02;
     ALTER TABLE sample.event_2027_03 DROP CONSTRAINT never;
     ALTER TABLE aside.event_2027_04 SET SCHEMA sample;
     DROP SCHEMA aside;
     ALTER TABLE sample.event DROP CONSTRAINT event_pkey;
     CREATE UNIQUE INDEX event_alone ON ONLY sample.event (id);`,
  );
  assert.deepEqual(await differences(name), [
    'sample.event: has 0 unique indexes; a monthly table has one',
    'sample.event: the index event_alone is not valid',
  ]);
});

test('months: a parent that is not divided by ranges of its declared uuid key gets no month [ADR-030]', async () => {
  const name = await database();
  const byList: Table = { ...event, name: 'sample.by_list' };
  const byText: Table = { ...event, name: 'sample.by_text', text: { id: 'code', note: 'firm' } };
  asOwner(
    name,
    `CREATE TABLE sample.by_text (${columns.replace('id uuid NOT NULL DEFAULT uuidv7()', 'id text NOT NULL')})
       PARTITION BY RANGE (id);
     ${render(byText)}
     CREATE TABLE sample.by_list (${columns}) PARTITION BY LIST (id);
     ${render(byList)}`,
  );
  const refused = (declared: Table, key: string): Promise<void> =>
    assert.rejects(
      run(name, { declared: [declared] }),
      new RegExp(`^Error: ${declared.name}: is not divided by ranges of the uuid column ${key}$`),
    );
  const otherKey = {
    ...event,
    writableColumns: ['firm_id', 'note'],
    monthly: { key: 'practice_id' },
  };
  await refused(otherKey, 'practice_id');
  await refused(byText, 'id');
  await refused(byList, 'id');
  await refused({ ...event, name: 'sample.work_item' }, 'id');
  for (const parent of ['sample.event', 'sample.by_text', 'sample.by_list']) {
    assert.deepEqual(await parts(name, parent), [], parent);
  }
  assert.deepEqual(await differences(name, null, [...all, byText, byList]), [
    'sample.by_list: is declared monthly and is not divided by ranges of id',
    'sample.by_text: id does not default to uuidv7()',
    'sample.by_text: its key id is not a uuid',
  ]);
});

test('months: a parent that belongs to no owner of roles.ts stops the run [ADR-003]', async () => {
  const name = await database();
  const foreign: Table = { ...event, name: 'sample.foreign_owned' };
  server.sql(
    name,
    `CREATE TABLE sample.foreign_owned (${columns}, PRIMARY KEY (id)) PARTITION BY RANGE (id);`,
  );
  await assert.rejects(
    run(name, { declared: [foreign] }),
    /its owner is not an owner of roles\.ts/,
  );
  await assert.rejects(
    run(name, { declared: [{ ...event, name: 'sample.nowhere' }] }),
    /sample\.nowhere/,
  );
  assert.deepEqual(await parts(name, 'sample.foreign_owned'), []);
});
