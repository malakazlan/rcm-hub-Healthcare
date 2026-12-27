import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DatabaseError, openDatabase, type Database } from '@rcm/data';
import { startServer } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import { answeringVersion, holidays } from './reads.ts';
import { readBundle } from './bundle.ts';
import { bytes, federal } from './test-support/bundles.ts';
import { firmSql, token } from './test-support/firm.ts';
import { loadDraft, release } from './versions.ts';

const server = startServer();
let name: string;
let db: Database;
before(async () => {
  name = await productDatabase(server);
  server.sql(name, firmSql);
  const pooler = await productPooler(server);
  db = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables,
    connections: 1,
  });
});
after(async () => {
  await db.end();
  server.stop();
});

const asOf = '2027-06-30';
const ask = async (days: string[]): Promise<Awaited<ReturnType<typeof holidays>>> => {
  const answer = await db.inScope(token, (tx) => holidays(tx, days, asOf));
  assert.ok(answer.opened);
  return answer.value;
};
const version = async (day: string): Promise<string | null> => {
  const answer = await db.inScope(token, (tx) => answeringVersion(tx, 'holiday_list', day, asOf));
  assert.ok(answer.opened);
  return answer.value;
};

test('reads: a firm asks through the pooler, before a release and after it [ADR-049, FR-B11-072]', async () => {
  const file = bytes(federal());
  const read = readBundle(file);
  assert.ok(read.ok);
  const unknown = [{ day: '2027-07-05', version: null, isHoliday: null, itemKey: null }];
  assert.deepEqual(await ask(['2027-07-05']), unknown);
  assert.equal(await version('2027-07-05'), null);
  const url = server.url(name, 'rcm_migration');
  await loadDraft(url, file, '0193a000-0000-7000-8000-000000000002');
  assert.deepEqual(await ask(['2027-07-05']), unknown);
  assert.equal(await version('2027-07-05'), null);

  const releasedBy = '0193a000-0000-7000-8000-000000000003';
  assert.equal(await release(url, { version: 1, releasedBy, sha256: read.sha256 }), 'released');
  const id = server.sql(name, 'SELECT id FROM platform.operator_table_version');
  assert.equal(await version('2027-07-05'), id);
  assert.equal(await version('2030-07-04'), null);
  // As of a day before it applied, it answers for none of its days.
  const early = await db.inScope(token, (tx) =>
    answeringVersion(tx, 'holiday_list', '2027-07-05', '2026-12-31'),
  );
  assert.ok(early.opened);
  assert.equal(early.value, null);
  assert.deepEqual(await ask(['2027-12-31', '2027-07-04', '2030-07-04', '2027-12-31']), [
    { day: '2027-12-31', version: id, isHoliday: true, itemKey: 'federal_2028' },
    { day: '2027-07-04', version: id, isHoliday: false, itemKey: 'federal_2027' },
    { day: '2030-07-04', version: null, isHoliday: null, itemKey: null },
    { day: '2027-12-31', version: id, isHoliday: true, itemKey: 'federal_2028' },
  ]);
  assert.deepEqual(await ask([]), []);
});

test('reads: more days than one call takes are an error, and not a shorter answer [FR-B11-072]', async () => {
  await assert.rejects(
    ask(Array.from({ length: 3661 }, () => '2027-07-05')),
    (error: unknown) => error instanceof DatabaseError && error.code === '54000',
  );
});
