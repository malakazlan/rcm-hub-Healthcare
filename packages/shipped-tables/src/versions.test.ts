import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { asTablesOwner } from '@rcm/schema';
import { startServer } from '@rcm/test-db';
import { productDatabase } from '@rcm/test-product';
import { readBundle } from './bundle.ts';
import { bytes, changed, federal } from './test-support/bundles.ts';
import { loadDraft, release } from './versions.ts';

const server = startServer();
after(() => {
  server.stop();
});

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
/** Two invented people of the operator. */
const [accountA, accountB] = [uuid('0a'), uuid('0b')];
const asMigration = (database: string): string => server.url(database, 'rcm_migration');

const tables = [
  'platform.operator_table_version',
  'platform.holiday_list',
  'platform.holiday_list_day',
];
/** How many versions, lists and days there are. */
const counts = (database: string): number[] =>
  tables.map((table) => Number(server.sql(database, `SELECT count(*) FROM ${table}`)));
/** Every row, each with the transaction that wrote it. */
const held = (database: string): string =>
  tables
    .map((table) => server.sql(database, `SELECT xmin, t::text FROM ${table} AS t ORDER BY 2`))
    .join('\n');
const states = (database: string): string =>
  server.sql(database, `SELECT version, state FROM ${tables[0] ?? ''} ORDER BY version`);
const numbered = (version: number): Uint8Array =>
  changed((file) => {
    file.manifest.version = version;
  });
const hashOf = (file: Uint8Array): string => {
  const read = readBundle(file);
  assert.ok(read.ok);
  return read.sha256;
};
const isHoliday = (database: string, day: string): string =>
  server.sql(
    database,
    `SELECT is_holiday FROM platform.holiday_day('holiday_list', '{${day}}', '2027-06-30')`,
  );

test('load and release: a bundle becomes a draft, and a second person releases it [FR-P6-057, SR-B11-09]', async () => {
  const database = await productDatabase(server);
  const url = asMigration(database);
  const file = bytes(federal());
  assert.deepEqual(await loadDraft(url, file, accountA), {
    answer: 'loaded',
    sha256: hashOf(file),
  });
  assert.deepEqual(counts(database), [1, 3, 33]);
  assert.equal(
    server.sql(
      database,
      `SELECT operator_table, version, owner, source, applies_from, covers_from, covers_to, last_reviewed_on,
              prepared_by, released_by, change_request, released_at, state
         FROM platform.operator_table_version`,
    ),
    [
      'holiday_list',
      '1',
      '0193a000-0000-7000-8000-000000000001',
      'An invented note on the list of federal holidays, 27 December 2026',
      '2027-01-01',
      '2027-01-01',
      '2029-12-31',
      '',
      accountA,
      '',
      '',
      '',
      'draft',
    ].join('|'),
  );
  assert.equal(
    server.sql(
      database,
      `SELECT l.item_key, count(*), min(d.observed_on), max(d.observed_on)
         FROM platform.holiday_list AS l JOIN platform.holiday_list_day AS d ON d.holiday_list = l.id
        GROUP BY l.id ORDER BY l.year`,
    ),
    [
      'federal_2027|11|2027-01-01|2027-12-24',
      'federal_2028|11|2027-12-31|2028-12-25',
      'federal_2029|11|2029-01-01|2029-12-25',
    ].join('\n'),
  );
  // A draft answers nobody.
  assert.equal(isHoliday(database, '2027-07-05'), '');

  const drafted = held(database);
  const right = { version: 1, releasedBy: accountB, sha256: hashOf(file) };
  assert.equal(await release(url, { ...right, version: 2 }), 'not_found');
  assert.equal(await release(url, { ...right, releasedBy: accountA }), 'same_person');
  assert.equal(await release(url, { ...right, sha256: '0'.repeat(64) }), 'other_content');
  assert.equal(held(database), drafted);
  assert.equal(await release(url, right), 'released');
  assert.equal(states(database), '1|released');
  assert.equal(isHoliday(database, '2027-07-05'), 't');
  const released = held(database);
  assert.equal(await release(url, right), 'not_draft');
  assert.equal(held(database), released);
});

test('load: a file that is no bundle writes nothing, and says where it is wrong [FR-P6-057]', async () => {
  const database = await productDatabase(server);
  const file = federal();
  assert.deepEqual(
    await loadDraft(
      asMigration(database),
      bytes({ ...file, manifest: { ...file.manifest, version: 0 } }),
      accountA,
    ),
    {
      answer: 'not_a_bundle',
      place: 'manifest.version',
      rule: 'is not a whole number from 1 to 1000000',
    },
  );
  assert.deepEqual(counts(database), [0, 0, 0]);
});

test('load: a version is new, and higher than every other of its table [FR-P6-057]', async () => {
  const database = await productDatabase(server);
  const url = asMigration(database);
  const first = numbered(3);
  assert.equal((await loadDraft(url, first, accountA)).answer, 'loaded');
  const before = held(database);
  // A draft in the way is not replaced, nor is a released version.
  assert.deepEqual(await loadDraft(url, first, accountB), { answer: 'exists' });
  assert.equal(held(database), before);
  const right = { version: 3, releasedBy: accountB, sha256: hashOf(first) };
  assert.equal(await release(url, right), 'released');
  assert.deepEqual(await loadDraft(url, first, accountB), { answer: 'exists' });
  assert.deepEqual(await loadDraft(url, numbered(2), accountA), { answer: 'not_higher' });
  assert.equal((await loadDraft(url, numbered(7), accountA)).answer, 'loaded');
  assert.equal(states(database), '3|released\n7|draft');
  // Another table has numbers of its own.
  server.sql(
    database,
    `INSERT INTO platform.operator_table VALUES ('sample_list', 1, 'invented', 12, 'a test');
     INSERT INTO platform.operator_table_version (operator_table, version, owner, source, applies_from, prepared_by, state)
     VALUES ('sample_list', 9, '${accountA}', 'invented', '2027-01-01', '${accountA}', 'draft')`,
  );
  assert.equal((await loadDraft(url, numbered(8), accountA)).answer, 'loaded');
});

test('release: a version that says nothing stays a draft [ST-B11-09]', async () => {
  const database = await productDatabase(server);
  // No bundle is read as one, so it is written past the package.
  server.sql(
    database,
    `INSERT INTO platform.operator_table_version (operator_table, version, owner, source, applies_from, prepared_by, state)
     VALUES ('holiday_list', 1, '${accountA}', 'invented', '2027-01-01', '${accountA}', 'draft')`,
  );
  assert.equal(
    await release(asMigration(database), { version: 1, releasedBy: accountB, sha256: '' }),
    'empty',
  );
  assert.equal(states(database), '1|draft');
});

test('load: two of one version at once leave one draft, and it is whole [ADR-049]', async () => {
  const database = await productDatabase(server);
  const url = asMigration(database);
  const other = changed((file) => {
    file.content.lists.pop();
  });
  const answers = await Promise.all([
    loadDraft(url, bytes(federal()), accountA),
    loadDraft(url, other, accountB),
  ]);
  assert.deepEqual(answers.map(({ answer }) => answer).sort(), ['exists', 'loaded']);
  assert.deepEqual(counts(database), answers[0].answer === 'loaded' ? [1, 3, 33] : [1, 2, 22]);
});

test('release: beside a load of the next version both end, and each is whole [ADR-049]', async () => {
  const database = await productDatabase(server);
  const url = asMigration(database);
  const first = bytes(federal());
  await loadDraft(url, first, accountA);
  const [released, loaded] = await Promise.all([
    release(url, { version: 1, releasedBy: accountB, sha256: hashOf(first) }),
    loadDraft(url, numbered(2), accountA),
  ]);
  assert.equal(released, 'released');
  assert.equal(loaded.answer, 'loaded');
  assert.equal(states(database), '1|released\n2|draft');
  assert.deepEqual(counts(database), [2, 6, 66]);
  // The second is released as it was loaded.
  const right = { version: 2, releasedBy: accountB, sha256: hashOf(numbered(2)) };
  assert.equal(await release(url, right), 'released');
});

test('load and release: neither runs beside a run of the migrations [ADR-041]', async () => {
  const database = await productDatabase(server);
  const url = asMigration(database);
  const file = bytes(federal());
  const wait = { waitForRunMs: 0 };
  const right = { version: 1, releasedBy: accountB, sha256: hashOf(file) };
  const busy = /another migration run is active/;
  await asTablesOwner(url, async () => {
    await assert.rejects(loadDraft(url, file, accountA, wait), busy);
    await assert.rejects(release(url, right, wait), busy);
  });
  assert.deepEqual(counts(database), [0, 0, 0]);
  assert.equal((await loadDraft(url, file, accountA, wait)).answer, 'loaded');
});

test('load: a connection that is lost on the way leaves no draft [ADR-049]', async () => {
  const database = await productDatabase(server);
  const url = asMigration(database);
  // Every day waits, so that the load can be cut while its version and lists are written.
  server.sql(
    database,
    `CREATE FUNCTION platform.slow() RETURNS trigger LANGUAGE plpgsql AS
       'BEGIN PERFORM pg_catalog.pg_sleep(20); RETURN NEW; END';
     CREATE TRIGGER slow BEFORE INSERT ON platform.holiday_list_day
       FOR EACH ROW EXECUTE FUNCTION platform.slow();
     GRANT EXECUTE ON FUNCTION platform.slow() TO rcm_owner_tables;`,
  );
  const cut = assert.rejects(loadDraft(url, bytes(federal()), accountA));
  const sleeping =
    "FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'";
  const deadline = Date.now() + 15_000;
  while (server.sql(database, `SELECT count(*) ${sleeping}`) !== '1') {
    assert.ok(Date.now() < deadline, 'the load never came to its days');
    await pause(50);
  }
  assert.equal(server.sql(database, `SELECT pg_terminate_backend(pid) ${sleeping}`), 't');
  await cut;
  assert.deepEqual(counts(database), [0, 0, 0]);
  server.sql(database, 'DROP FUNCTION platform.slow() CASCADE');
  assert.equal((await loadDraft(url, bytes(federal()), accountA)).answer, 'loaded');
});

test('load and release: what the database did otherwise than asked is an error [ADR-049]', async () => {
  const database = await productDatabase(server);
  const url = asMigration(database);
  server.sql(
    database,
    `CREATE FUNCTION platform.other_day() RETURNS trigger LANGUAGE plpgsql AS
       'BEGIN NEW.observed_on := NEW.observed_on + 1; RETURN NEW; END';
     CREATE TRIGGER other_day BEFORE INSERT ON platform.holiday_list_day
       FOR EACH ROW EXECUTE FUNCTION platform.other_day();
     GRANT EXECUTE ON FUNCTION platform.other_day() TO rcm_owner_tables;`,
  );
  const file = bytes(federal());
  await assert.rejects(loadDraft(url, file, accountA), /what was stored is not what was read/);
  assert.deepEqual(counts(database), [0, 0, 0]);
  server.sql(
    database,
    `DROP FUNCTION platform.other_day() CASCADE;
     SET ROLE rcm_owner_tables;
     CREATE OR REPLACE FUNCTION platform.operator_table_release(
       table_code text, version_number integer, second_person uuid, seen_sha256 text
     ) RETURNS text LANGUAGE sql AS 'SELECT ''perhaps''';`,
  );
  await assert.rejects(
    release(url, { version: 1, releasedBy: accountB, sha256: hashOf(file) }),
    /gave no answer that is known/,
  );
});

test('load and release: only the migration login takes either step [ADR-049, LD-180]', async () => {
  const database = await productDatabase(server);
  const file = bytes(federal());
  for (const login of ['rcm_application', 'rcm_emergency', undefined]) {
    const url = server.url(database, login);
    const only = /only the migration login takes this step/;
    await assert.rejects(loadDraft(url, file, accountA), only);
    await assert.rejects(
      release(url, { version: 1, releasedBy: accountB, sha256: hashOf(file) }),
      only,
    );
  }
  assert.deepEqual(counts(database), [0, 0, 0]);
});

test('load and release: a person is an identifier, or nothing is sent [SR-B11-09]', async () => {
  const nobody = 'postgres://rcm_migration@127.0.0.1:1/none';
  const file = bytes(federal());
  for (const person of ['', 'A Person', `${accountA} `, accountB.toUpperCase()]) {
    await assert.rejects(loadDraft(nobody, file, person), TypeError);
    await assert.rejects(
      release(nobody, { version: 1, releasedBy: person, sha256: hashOf(file) }),
      TypeError,
    );
  }
});
