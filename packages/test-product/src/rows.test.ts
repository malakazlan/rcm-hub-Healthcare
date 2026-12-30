import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { tables, type Table } from '@rcm/schema';
import { isSynthetic } from '@rcm/synthetic';
import { startServer } from '@rcm/test-db';
import { productDatabase } from './index.ts';
import { dayOfRows, seedRows, type Place, type Seeded } from './rows.ts';
import { samples } from './samples.ts';
import { shapeSamples, shapeSql, shapeTables } from './test-support/shapes.ts';

const server = startServer();
after(() => {
  server.stop();
});

const places: Place[] = [
  { firm: 'A', practice: 'A1', account: 'a' },
  { firm: 'A', practice: 'A2', account: 'b' },
  { firm: 'B', practice: 'B1', account: 'c' },
];
const all: Table[] = [...tables, ...shapeTables];
const everySample = { ...samples, ...shapeSamples };

/** A database of the product with the sample tables, and whatever else a test adds. */
async function made(more = ''): Promise<string> {
  const database = await productDatabase(server, dayOfRows);
  server.sql(database, `${shapeSql}\n${more}`);
  return database;
}
const count = (database: string, table: string): number =>
  Number(server.sql(database, `SELECT count(*) FROM ${table}`));
/** A table of the test alone, declared as little as the generator reads. */
const declared = (name: string, text: Table['text'] = {}): Table => ({
  name,
  kind: 'technical',
  shape: { by: 'platform', reason: 'a table of this test' },
  rights: { rcm_application: ['SELECT'] },
  dataClass: 'C1',
  erase: { kept: 'a table of this test' },
  export: { not: 'a table of this test' },
  text,
});

let first: Seeded;
let firstDatabase: string;

test('rows: every table gets a row the database accepts, for every place [SR-P2-025]', async () => {
  firstDatabase = await made();
  first = seedRows(server, firstDatabase, all, places, everySample);
  const rowsOf = (table: string): number => first.rows.filter((row) => row.table === table).length;
  // A firm of two places has one row; a practice and an account have one a place.
  assert.equal(rowsOf('identity.firm'), 2);
  assert.equal(rowsOf('identity.practice'), 3);
  assert.equal(rowsOf('identity.account'), 3);
  assert.equal(rowsOf('sample.paper'), 3);
  // Where a row may be of the firm alone, each firm has one more.
  assert.equal(rowsOf('sample.notice'), 5);
  assert.equal(count(firstDatabase, 'sample.notice WHERE practice_id IS NULL'), 2);
  // A run of the platform that names a firm stands in the place of that firm, and so do its steps.
  assert.equal(rowsOf('identity.platform_job'), 3);
  assert.equal(count(firstDatabase, 'identity.platform_job WHERE concerned_firm_id IS NULL'), 0);
  assert.equal(
    count(
      firstDatabase,
      `queue.platform_step s JOIN identity.platform_job j
          ON j.id = s.platform_job_id AND j.concerned_firm_id = s.firm_id`,
    ),
    3,
  );
  // A job as one begins: with no number of practices that are not known yet.
  assert.equal(
    count(firstDatabase, 'identity.job WHERE practice_count = 0 AND NOT practices_resolved'),
    3,
  );
  for (const table of ['identity.job', 'identity.job_practice', 'queue.step']) {
    assert.equal(rowsOf(table), 3, table);
  }
  // A table no firm has a row in has one row; one that nobody reads is left alone.
  assert.equal(rowsOf('identity.permission'), 1);
  assert.equal(rowsOf('platform.scope_key'), 0);
  // The record of migrations holds what the migrations wrote, and nothing of ours.
  assert.equal(rowsOf('platform.schema_migration'), 0);
  assert.equal(count(firstDatabase, "platform.schema_migration WHERE name !~ '^[0-9]{14}_'"), 0);
  assert.equal(rowsOf('sample.server_key'), 0);
  // A list that came with its rows keeps them, and a table that refers to it takes the
  // first: nothing is added to it.
  assert.equal(rowsOf('audit.record_type'), 0);
  assert.equal(count(firstDatabase, 'audit.record_type'), 14);
  assert.equal(rowsOf('audit.action'), 0);
  assert.equal(rowsOf('audit.reason_code'), 0);
  assert.equal(count(firstDatabase, 'audit.reason_code'), 10);
  assert.equal(count(firstDatabase, "audit.event_record WHERE record_type = 'account'"), 3);
  // What it says it made is what the database holds.
  for (const { name } of all) {
    if (name.startsWith('platform.')) continue;
    if (['audit.record_type', 'audit.action', 'audit.reason_code'].includes(name)) continue;
    assert.equal(count(firstDatabase, name), rowsOf(name), name);
  }
  // A row stands in its place: the firm, the practice and the parent of that place.
  for (const place of places) {
    assert.equal(
      count(
        firstDatabase,
        `sample.paper p JOIN sample.folder f ON f.id = p.folder_id AND f.firm_id = p.firm_id
          WHERE p.firm_id = '${first.firm(place.firm)}' AND p.practice_id = '${first.practice(place.practice)}'`,
      ),
      1,
      place.practice,
    );
  }
  // A value from a list is the first of the list, and an empty column stays empty.
  assert.equal(server.sql(firstDatabase, 'SELECT DISTINCT state FROM identity.practice'), 'setup');
  assert.equal(count(firstDatabase, 'identity.role_grant WHERE ended_at IS NULL'), 3);
  // But not a column of a unique index: an empty value there would meet no other row's.
  assert.equal(count(firstDatabase, 'sample.paper WHERE ref IS NOT NULL'), 3);
  // One more row is valid and is not in the database.
  const more = first.rowFor('sample.folder', places[2] ?? assert.fail());
  assert.equal(more.firm_id, first.firm('B'));
  assert.equal(count(firstDatabase, `sample.folder WHERE id = '${more.id ?? ''}'`), 0);
  server.sql(
    firstDatabase,
    `INSERT INTO sample.folder (id, firm_id, label, note)
     VALUES ('${more.id ?? ''}', '${first.firm('B')}', '${more.label ?? ''}', '${more.note ?? ''}')`,
  );
});

test('rows: a table without a valid row fails, and says which column [X13]', async () => {
  const strictSql =
    'CREATE TABLE sample.strict (id uuid PRIMARY KEY, amount integer NOT NULL CHECK (amount > 100), word text NOT NULL);';
  const database = await made(
    `CREATE TABLE sample.odd (id uuid PRIMARY KEY, place point NOT NULL); ${strictSql}`,
  );
  const odd = declared('sample.odd');
  const strict = declared('sample.strict', { word: 'code' });
  assert.throws(() => seedRows(server, database, [...all, odd], places, everySample), {
    message: 'rows: sample.odd.place: no value for the type point; add a sample',
  });
  // A row the database refuses: the line of its error, and nothing of the row.
  // Nothing was written for the table that failed, nor after it.
  assert.equal(count(database, 'sample.odd'), 0);
  const refusing = await made(strictSql);
  assert.throws(() => seedRows(server, refusing, [...tables, strict], places, everySample), {
    message:
      'rows: sample.strict: new row for relation "strict" violates check constraint "strict_amount_check"; add a sample',
  });
  assert.equal(count(refusing, 'sample.strict'), 0);
  // The cure is a sample.
  const cured = await made(strictSql);
  seedRows(server, cured, [...tables, strict], places, {
    ...everySample,
    'sample.strict': { amount: (n) => String(101 + n) },
  });
  assert.equal(server.sql(cured, 'SELECT amount FROM sample.strict'), '101');
  // A table that is declared and not there, and keys that go in a circle.
  assert.throws(
    () => seedRows(server, cured, [...tables, declared('sample.nowhere')], places, everySample),
    { message: 'rows: not in the database: sample.nowhere' },
  );
  const circled = await made(`
    CREATE TABLE sample.egg (id uuid PRIMARY KEY, hen_id uuid NOT NULL);
    CREATE TABLE sample.hen (id uuid PRIMARY KEY, egg_id uuid NOT NULL REFERENCES sample.egg (id));
    ALTER TABLE sample.egg ADD FOREIGN KEY (hen_id) REFERENCES sample.hen (id);
  `);
  assert.throws(
    () =>
      seedRows(
        server,
        circled,
        [...tables, declared('sample.egg'), declared('sample.hen')],
        places,
        everySample,
      ),
    { message: 'rows: the foreign keys make a circle: sample.egg, sample.hen' },
  );
});

test('rows: every text about a person carries the marker [SYN]', () => {
  // One such column of a sample table: three rows and the one made after them. Two of the
  // settings: a row for each place and for each firm.
  first.rowFor('sample.paper', places[0] ?? assert.fail());
  assert.equal(first.personal.length, 4 + 2 * 5);
  for (const text of first.personal) {
    assert.ok(isSynthetic(text.split(' ').at(-1) ?? ''), text);
  }
  const held = server
    .sql(
      firstDatabase,
      `SELECT about FROM sample.paper
       UNION ALL SELECT value FROM settings.setting UNION ALL SELECT reason FROM settings.setting`,
    )
    .split('\n');
  assert.deepEqual(held.sort(), first.personal.slice(0, -1).sort());
  // A text that is not about a person is a plain word of its column.
  assert.match(server.sql(firstDatabase, 'SELECT min(label) FROM sample.paper'), /^label_[a-z]+$/);
});

test('rows: the same seed gives the same rows', async () => {
  const again = seedRows(server, await made(), all, places, everySample);
  assert.deepEqual(again.rows, first.rows);
  const dump = (database: string): string =>
    server.sql(
      database,
      `SELECT string_agg(t::text, ' ' ORDER BY t::text) FROM (
         SELECT * FROM identity.session) t`,
    );
  assert.equal(dump(firstDatabase).length > 0, true);
  const third = await made();
  const other = seedRows(server, third, all, places, everySample, 2);
  assert.notDeepEqual(other.rows, first.rows);
  assert.notEqual(other.firm('A'), first.firm('A'));
  // The rows in the database are the same too: no clock and no default took part.
  const fourth = await made();
  seedRows(server, fourth, all, places, everySample, 2);
  assert.equal(dump(fourth), dump(third));
});

test('rows: the order in which the database lists its tables changes no row', async () => {
  const listing = (database: string): string =>
    server.sql(database, "SELECT relname FROM pg_class WHERE relkind = 'r'");
  const moved = await made();
  // The catalogue holds the same tables in another order, as a cleaning of the server that
  // runs beside the migrations can leave it.
  server.sql(moved, 'CLUSTER pg_class USING pg_class_relname_nsp_index');
  assert.notEqual(listing(moved), listing(firstDatabase));
  const again = seedRows(server, moved, all, places, everySample);
  assert.deepEqual(
    again.rows.map(({ table }) => table),
    first.rows.map(({ table }) => table),
  );
  assert.deepEqual(again.rows, first.rows);
});
