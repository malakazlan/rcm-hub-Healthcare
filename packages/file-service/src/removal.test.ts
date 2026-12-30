import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { catalogue, rows, stepKindList, stepKindRows, stepKinds } from '@rcm/catalogue';
import { DatabaseError, openDatabase, type Database, type StepDatabase } from '@rcm/data';
import { dispatcher, unrecordedTo, type Dispatcher, type Result } from '@rcm/dispatcher';
import { createLogger } from '@rcm/logger';
import { directoryStore } from '@rcm/object-store';
import { startServer, until } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import { fileActions, fileOperations, placeNotKnown } from './index.ts';
import {
  documentsSql,
  readers,
  readerToken,
  type Reader,
  type WantedPart,
} from './test-support/documents.ts';
import { memoryKeys } from './test-support/memory-keys.ts';
import { memoryHashKeys, testQuarantine } from './test-support/quarantine.ts';
import {
  jobLogin,
  keyedHash,
  newFile,
  objectSql,
  plainHash,
  takenStep,
  type TestFile,
} from './test-support/stages.ts';
import { a1, a2, b1, firmA } from './test-support/uploads.ts';

const server = startServer();
const folder = mkdtempSync(join(tmpdir(), 'rcm-removal-'));
mkdirSync(join(folder, 'store'));
mkdirSync(join(folder, 'quarantine'));
let name: string;
let db: Database;
let jobs: StepDatabase;
let dispatch: Dispatcher['dispatch'];
const lines: string[] = [];
const logger = createLogger({ service: 'test', build: 'dev' }, (line) => void lines.push(line));

before(async () => {
  const registry = catalogue(
    fileOperations({
      store: directoryStore(join(folder, 'store')),
      keys: memoryKeys(),
      hashKeys: memoryHashKeys(),
      quarantine: testQuarantine(join(folder, 'quarantine')),
      acceptedHashes: null,
      whereFrom: placeNotKnown,
      logger,
    }),
    fileActions,
  );
  assert.ok(registry.ok, registry.ok ? '' : registry.problems.join('\n'));
  name = await productDatabase(server);
  server.sql(name, documentsSql);
  // The tests of the locks look from outside at an act that waits, which takes longer than the
  // 300 ms after which the login gives up.
  server.sql(name, `ALTER ROLE rcm_application IN DATABASE ${name} SET lock_timeout = '10s'`);
  await bringRows(server, name, {
    ...rows(registry),
    stepKinds: stepKindRows(
      stepKindList(
        stepKinds,
        tables.map((table) => table.name),
      ),
    ),
  });
  const pooler = await productPooler(server);
  const open = (login: string) => ({
    connectionString: pooler.url(name, login),
    tables,
    connections: 4,
    onUnrecorded: unrecordedTo(logger),
  });
  db = openDatabase(open('rcm_application'));
  jobs = openDatabase(open(jobLogin));
  ({ dispatch } = dispatcher({ registry, database: db, logger }));
});
beforeEach(() => {
  lines.length = 0;
  server.sql(
    name,
    `DELETE FROM files.removal; DELETE FROM files.classification_and_link; DELETE FROM files.part;
     DELETE FROM files.received_file; DELETE FROM files.received_file_live_key;
     DELETE FROM files.upload; DELETE FROM files.stored_object; DELETE FROM queue.step;
     DELETE FROM identity.job_practice; DELETE FROM identity.job;
     DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record; DELETE FROM audit.event;`,
  );
});
after(async () => {
  await db.end();
  await jobs.end();
  rmSync(folder, { recursive: true, force: true });
  server.stop();
});

type Row = Record<string, unknown>;
const asked = (sql: string): Row[] =>
  JSON.parse(server.sql(name, `SELECT coalesce(json_agg(t), '[]') FROM (${sql}) t`)) as Row[];
const only = (sql: string): Row => {
  const [row, ...others] = asked(sql);
  assert.ok(row, `none: ${sql}`);
  assert.deepEqual(others, []);
  return row;
};

const orNull = (text: string | null): string => (text === null ? 'NULL' : `'${text}'`);
let bytesOf = 1000;
interface Sealed extends TestFile {
  /** The documents of it, by their number less one. */
  parts: string[];
  bytes: number;
}
type Wanted = Pick<WantedPart, 'practice' | 'kind' | 'restricted' | 'state' | 'fileStateOk'>;
/** A sealed file with a document for each that is wanted. */
function sealed(wanted: Wanted[]): Sealed {
  const bytes = (bytesOf += 1);
  const file = newFile(server, name, { state: 'sealed', bytes });
  const parts = wanted.map(() => randomUUID());
  const each = wanted.map(
    (
      { practice = a1, kind = null, restricted = null, state = 'ready', fileStateOk = true },
      at,
    ) => {
      const id = String(parts[at]);
      return `INSERT INTO files.part (id, firm_id, practice_id, receipt_id, received_file_id, number, origin, received_at,
                                    received_file_hash, content_hash, page_range, page_count, file_name,
                                    document_kind, restricted_kind, file_state_ok, state)
            VALUES ('${id}', '${firmA}', ${orNull(practice)}, '${file.key}', '${file.file}', ${String(at + 1)}, 'platform',
                    '2027-01-15T12:00:00Z', '${keyedHash(bytes)}', '${plainHash(bytes)}', '[1]', 3,
                    'an invented name.pdf', ${orNull(kind)}, ${orNull(restricted)}, ${String(fileStateOk)}, '${state}');`;
    },
  );
  server.sql(name, each.join('\n'));
  return { ...file, parts, bytes };
}
/** One document of a file of its own. */
const placed = (wanted: Wanted = {}): Sealed & { part: string } => {
  const file = sealed([wanted]);
  return { ...file, part: String(file.parts[0]) };
};
const partRow = (id: string): unknown[] =>
  Object.values(only(`SELECT state, version FROM files.part WHERE id = '${id}'`));
const isLive = (key: string): unknown =>
  only(`SELECT is_live FROM files.received_file_live_key WHERE id = '${key}'`).is_live;
const removalRow = (id: unknown): Row =>
  only(`SELECT practice_id, part_id, received_file_id, reason_code, state_before, removed_by,
               restored_by, restored_at IS NOT NULL AS was_restored, state, version
          FROM files.removal WHERE id = '${String(id)}'`);
/** Moves the time of a removal back. */
const ago = (removal: unknown, length: string): string =>
  server.sql(
    name,
    `UPDATE files.removal SET removed_at = clock_timestamp() - interval '${length}' WHERE id = '${String(removal)}'`,
  );

type Answer = Result & { output?: Row };
const call = (
  who: Reader,
  operation: string,
  input: unknown,
  key = randomUUID(),
): Promise<Answer> =>
  dispatch({
    name: operation,
    caller: 'session',
    token: readerToken(who),
    input,
    key,
  }) as Promise<Answer>;
const remove = (
  part: string,
  {
    who = 'remover',
    practice = a1,
    version = 1,
    reason = 'uploaded_by_mistake',
  }: { who?: Reader; practice?: string | null; version?: number; reason?: string } = {},
): Promise<Answer> => call(who, 'part.remove', { practice, part, version, reason });
const restore = (
  removal: unknown,
  { who = 'remover', practice = a1 }: { who?: Reader; practice?: string | null } = {},
): Promise<Answer> => call(who, 'part.restore', { practice, removal });
const opened = (part: string, who: Reader = 'remover', practice = a1): Promise<Answer> =>
  call(who, 'document.open', { practice, part });
const giveUp = (
  received_file: string,
  { who = 'remover', practice = a1 }: { who?: Reader; practice?: string } = {},
): Promise<Answer> =>
  call(who, 'file.give_up', { practice, received_file, reason: 'failed_file_given_up' });
const removals = (
  who: Reader = 'remover',
  practice: string | null = a1,
  limit = 100,
): Promise<Answer> => call(who, 'removal.list', { practice, limit });
const no = (answer: string) => ({ answer });
/** The removal of a document that goes through. */
async function removed(part: string, more: Parameters<typeof remove>[1] = {}): Promise<unknown> {
  const answer = await remove(part, more);
  assert.equal(answer.answer, 'ok');
  assert.ok(answer.output);
  assert.deepEqual(Object.keys(answer.output), ['removal']);
  return answer.output.removal;
}

/** The kind and the constraint of what the database refused with, or the value. */
async function told(work: Promise<unknown>): Promise<unknown> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof DatabaseError)) throw error;
    return [error.kind, error.constraint].filter((part) => part !== null).join(' ');
  }
}
/** A function in the scope of a person: its rows, or the word with which it refused. */
const direct = (who: Reader, sql: string, values: unknown[]): Promise<unknown> =>
  told(
    (async () => {
      const answer = await db.inScope(readerToken(who), (tx) => tx.query<Row>(sql, values));
      assert.ok(answer.opened);
      return answer.value;
    })(),
  );
const removeSql = 'SELECT * FROM files.part_remove($1, $2, $3)';
const restoreSql = 'SELECT * FROM files.part_restore($1)';
const giveUpSql = 'SELECT files.file_give_up($1, $2, $3) AS removal';

/** The same bytes sent again, by the function through which every upload is received. */
async function receivedAgain(
  bytes: number,
  { who = 'remover', practice = a1 }: { who?: Reader; practice?: string } = {},
): Promise<{ outcome: unknown; receipt: unknown; earlier: unknown }> {
  const [upload, object, file] = [randomUUID(), randomUUID(), randomUUID()];
  const { account, firm } = readers[who];
  server.sql(
    name,
    `INSERT INTO files.upload (id, firm_id, account_id, practice_id, declared_size, bytes_stored)
     VALUES ('${upload}', '${firm}', '${account}', '${practice}', 100, 100);
     ${objectSql(object, 'received_file', file, firm)};`,
  );
  const [row] = (await direct(
    who,
    `SELECT outcome, receipt FROM files.receive_file($1, $2, $3, $4, $5, 100, 'an invented name.pdf')`,
    [upload, file, object, keyedHash(bytes), plainHash(bytes)],
  )) as [Row];
  const [made] = asked(`SELECT earlier_receipt_id FROM files.received_file WHERE id = '${file}'`);
  return { outcome: row.outcome, receipt: row.receipt, earlier: made?.earlier_receipt_id ?? null };
}

const events = (): Row[] =>
  asked(
    `SELECT e.action, e.outcome, e.practice_id AS practice, e.record_type AS type, r.subject_id AS record, e.detail
       FROM audit.event e LEFT JOIN audit.identity_record r
         ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier ORDER BY e.id`,
  );

test('remove: document.open → not_found at once; restore on day 30 works, on day 31 conflict [FR-P4-025]', async () => {
  const { part, key } = placed();
  assert.equal((await opened(part)).answer, 'ok');
  const removal = await removed(part);
  assert.deepEqual(await opened(part), no('not_found'));
  assert.deepEqual(partRow(part), ['removed', 2]);
  assert.deepEqual(removalRow(removal), {
    practice_id: a1,
    part_id: part,
    received_file_id: null,
    reason_code: 'uploaded_by_mistake',
    state_before: 'ready',
    removed_by: readers.remover.account,
    restored_by: null,
    was_restored: false,
    state: 'hidden',
    version: 1,
  });

  // One second past 30 days, and then a minute before: only the second is in time.
  ago(removal, '30 days 1 second');
  assert.deepEqual(await restore(removal), no('conflict'));
  assert.equal(await direct('remover', restoreSql, [removal]), 'check too_late');
  assert.deepEqual(partRow(part), ['removed', 2]);
  assert.equal(isLive(key), false);
  ago(removal, '29 days 23 hours 59 minutes');
  assert.deepEqual(await restore(removal), { answer: 'ok', output: { part, state: 'ready' } });
  assert.deepEqual(partRow(part), ['ready', 3]);
  assert.equal(isLive(key), true);
  assert.equal((await opened(part)).answer, 'ok');
  const { restored_by, was_restored, state, version } = removalRow(removal);
  assert.deepEqual(
    [restored_by, was_restored, state, version],
    [readers.remover.account, true, 'restored', 2],
  );
});

test('remove: the document is hidden from everyone, and from its next page, whoever holds what [FR-P4-025, SR-P4-029]', async () => {
  const { part } = placed();
  const listed = async (): Promise<unknown> =>
    (await call('head', 'document.list', { practice: a1, limit: 100 })).output?.count;
  assert.equal(await listed(), 1);
  await removed(part);
  for (const who of ['ordinary', 'manager', 'head', 'sorter', 'remover'] as const) {
    assert.deepEqual(await opened(part, who), no('not_found'), who);
  }
  assert.equal(await listed(), 0);
});

test('restore: a part removed as needs_attention returns as needs_attention; with the same bytes received again meanwhile → conflict; file_state_ok false → conflict [FR-P4-124]', async () => {
  for (const state of ['ready', 'needs_attention', 'failed']) {
    const { part, key } = placed({ state });
    const removal = await removed(part);
    assert.equal(removalRow(removal).state_before, state);
    assert.deepEqual(await restore(removal), { answer: 'ok', output: { part, state } });
    assert.deepEqual(partRow(part), [state, 3]);
    assert.equal(isLive(key), true);
  }

  const again = placed({ state: 'needs_attention' });
  const removal = await removed(again.part);
  const second = await receivedAgain(again.bytes);
  assert.equal(second.outcome, 'received');
  assert.equal(await direct('remover', restoreSql, [removal]), 'check other_receipt_live');
  assert.deepEqual(await restore(removal), no('conflict'));
  // One live receipt, and it is the second.
  assert.deepEqual([isLive(again.key), isLive(String(second.receipt))], [false, true]);
  assert.deepEqual(partRow(again.part), ['removed', 2]);
  assert.equal(removalRow(removal).state, 'hidden');

  const bad = placed();
  const ofBad = await removed(bad.part);
  for (const state of ['removed', 'quarantined']) {
    server.sql(
      name,
      `UPDATE files.part SET file_state_ok = false, state = '${state}' WHERE id = '${bad.part}'`,
    );
    assert.equal(await direct('remover', restoreSql, [ofBad]), 'check quarantined', state);
    assert.deepEqual(await restore(ofBad), no('conflict'), state);
    const listed = JSON.stringify((await removals()).output);
    assert.ok(listed.includes(again.part) && !listed.includes(bad.part), state);
  }
  assert.equal(isLive(bad.key), false);
});

test('restore: a removal is undone once, and one that is of a later removal stays [FR-P4-124]', async () => {
  const { part } = placed();
  const first = await removed(part);
  assert.equal((await restore(first)).answer, 'ok');
  assert.deepEqual(await restore(first), no('conflict'));
  const second = await removed(part, { version: 3 });
  assert.notEqual(second, first);
  assert.deepEqual(await restore(first), no('conflict'));
  assert.deepEqual(partRow(part), ['removed', 4]);
  const listed = (await removals()).output?.removals as Row[];
  assert.deepEqual(
    listed.map(({ id }) => id),
    [second],
  );
  assert.equal((await restore(second)).answer, 'ok');
});

test('remove: with every part of the file removed the same bytes are received (new receipt linked to the earlier); with one part live → duplicate [FR-P4-040]', async () => {
  const { parts, key, bytes, file } = sealed([{}, {}, { practice: a2 }]);
  const [one, two, other] = parts as [string, string, string];
  await removed(one);
  assert.equal(isLive(key), true);
  assert.equal((await receivedAgain(bytes)).outcome, 'duplicate');
  // Also when the sealed file itself is gone (FR-P4-109).
  server.sql(
    name,
    `UPDATE files.part SET received_file_id = NULL; DELETE FROM files.received_file WHERE id = '${file}'`,
  );
  await removed(two);
  assert.equal(isLive(key), true);
  assert.equal((await receivedAgain(bytes)).outcome, 'duplicate');
  await removed(other, { who: 'partner', practice: a2 });
  assert.equal(isLive(key), false);
  const again = await receivedAgain(bytes);
  assert.deepEqual([again.outcome, again.earlier], ['received', key]);
  assert.notEqual(again.receipt, key);
});

test('remove: which states of the other documents keep the key live [FR-P4-040, FR-P4-053]', async () => {
  for (const [state, keeps] of [
    ['held', true],
    ['waiting', true],
    ['reading', true],
    ['ready', true],
    ['needs_attention', true],
    ['failed', true],
    ['quarantined', true],
    ['removed', false],
    ['replaced_by_split', false],
    ['being_erased', false],
  ] as const) {
    const { parts, key } = sealed([{}, { state }]);
    await removed(String(parts[0]));
    assert.equal(isLive(key), keeps, state);
  }
  // The document of another file says nothing of this one.
  const another = placed();
  const { part, key } = placed();
  await removed(part);
  assert.deepEqual([isLive(key), isLive(another.key)], [false, true]);
});

test('restore: with another document of the file live the key stays as it is [FR-P4-124, FR-P4-040]', async () => {
  const { parts, key } = sealed([{}, {}]);
  const [one, other] = parts as [string, string];
  const [first, second] = [await removed(one), await removed(other)];
  assert.equal(isLive(key), false);
  assert.equal((await restore(first)).answer, 'ok');
  assert.equal(isLive(key), true);
  assert.equal((await restore(second)).answer, 'ok');
  assert.equal(isLive(key), true);
});

test('remove: reason wrong_practice; the second receipt under the other practice is accepted; no path changes practice_id [FR-P4-026]', async () => {
  const { part, bytes, key } = placed();
  const removal = await removed(part, { reason: 'wrong_practice' });
  assert.equal(removalRow(removal).reason_code, 'wrong_practice');
  const second = await receivedAgain(bytes, { who: 'partner', practice: a2 });
  assert.deepEqual([second.outcome, second.earlier], ['received', key]);
  assert.equal(only(`SELECT practice_id FROM files.part WHERE id = '${part}'`).practice_id, a1);

  // Every function of the database, whatever its schema, without its comments and its quotes.
  const bodies = asked(
    `SELECT p.oid::regprocedure::text AS name, coalesce(pg_get_function_sqlbody(p.oid), p.prosrc) AS body
       FROM pg_proc p WHERE p.pronamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')`,
  ).map((one) => ({
    name: String(one.name),
    body: String(one.body).replaceAll(/--[^\n]*|\/\*.*?\*\/|"/gs, ' '),
  }));
  const changesParts = /UPDATE\s+(?:ONLY\s+)?files\.part\b/i;
  // Alone, after others, and in a list of columns in brackets.
  const givesPractice = /(?:\bSET|,)\s*practice_id\s*=|\bSET\s*\([^)]*\bpractice_id\b/i;
  assert.deepEqual(
    bodies
      .filter(({ body }) => changesParts.test(body))
      .map((one) => one.name)
      .sort(),
    [
      'files.kind_move(files.part,text)',
      'files.part_remove(uuid,integer,text)',
      'files.part_restore(uuid)',
      'files.read_begin(uuid)',
      'files.read_fail(uuid,text)',
      'files.read_release(uuid)',
      'files.read_store(uuid,jsonb)',
    ],
  );
  assert.deepEqual(
    bodies.filter(({ body }) => givesPractice.test(body)).map((one) => one.name),
    [],
  );
  for (const [table, set] of [
    ['UPDATE files.part\n AS p', 'SET practice_id = other'],
    ['update  only\tfiles.part', "set state = 'ready',\n practice_id=other"],
    ['UPDATE files.part', 'SET (state, practice_id) = (a, b)'],
  ] as const) {
    assert.match(table, changesParts);
    assert.match(`${table} ${set}`, givesPractice);
  }
});

test('give_up: a failed received file gets a removal row, its live key ends, the same bytes are received again [FR-P4-157]', async () => {
  const bytes = 41;
  const { file, key } = newFile(server, name, {
    state: 'failed',
    attempts: 3,
    reason: 'worker_failed',
    bytes,
  });
  assert.equal((await receivedAgain(bytes)).outcome, 'duplicate');
  const answer = await giveUp(file);
  assert.equal(answer.answer, 'ok');
  assert.deepEqual(removalRow(answer.output?.removal), {
    practice_id: a1,
    part_id: null,
    received_file_id: file,
    reason_code: 'failed_file_given_up',
    state_before: 'failed',
    removed_by: readers.remover.account,
    restored_by: null,
    was_restored: false,
    state: 'hidden',
    version: 1,
  });
  const row = only(
    `SELECT state, version, abs(extract(epoch FROM clock_timestamp() - given_up_at)) < 300 AS is_now
       FROM files.received_file WHERE id = '${file}'`,
  );
  assert.deepEqual(row, { state: 'failed', version: 2, is_now: true });
  assert.equal(isLive(key), false);
  const again = await receivedAgain(bytes);
  assert.deepEqual([again.outcome, again.earlier], ['received', key]);
  // It is given up once, and the key of the second receipt is not touched.
  assert.deepEqual(await giveUp(file), no('conflict'));
  assert.equal(isLive(String(again.receipt)), true);
});

test('restore: a file that was given up is no document: nothing restores it, and no list has it [FR-P4-124, FR-P4-157]', async () => {
  const { file, key } = newFile(server, name, { state: 'failed' });
  const removal = (await giveUp(file)).output?.removal;
  assert.ok(removal);
  for (const [who, practice] of [
    ['remover', a1],
    ['head', a1],
    ['head', null],
  ] as const) {
    assert.deepEqual(await restore(removal, { who, practice }), no('not_found'), who);
    assert.equal(await direct(who, restoreSql, [removal]), 'check not_found', who);
    assert.deepEqual((await removals(who, practice)).answer, 'ok');
    assert.deepEqual((await removals(who, practice)).output, { removals: [] }, who);
  }
  assert.equal(removalRow(removal).state, 'hidden');
  assert.equal(isLive(key), false);
});

test('give_up: a file that is not failed is a conflict, and one that is not of the firm is not found [FR-P4-157, NFR-ISO]', async () => {
  for (const state of [
    ...['received', 'waiting', 'checking', 'held_unread', 'to_be_sorted', 'sealed'],
    ...['quarantined', 'being_erased'],
  ]) {
    const { file, key } = newFile(server, name, { state });
    assert.deepEqual(await giveUp(file), no('conflict'), state);
    assert.equal(isLive(key), true, state);
  }
  const { file, key } = newFile(server, name, { state: 'failed' });
  assert.deepEqual(await giveUp(file, { who: 'stranger' }), no('not_found'));
  assert.deepEqual(await giveUp(randomUUID()), no('not_found'));
  assert.equal(isLive(key), true);
  assert.deepEqual(asked('SELECT id FROM files.removal'), []);
});

test('give_up: by a holder of file.remove for assigned practices, of a file that came for one of them [FR-P4-157, SR-P2-057]', async () => {
  // The mark that the matrix of the permissions gives to every role that holds this one.
  const marks = asked(
    `SELECT DISTINCT rp.scope_mark FROM identity.role_permission rp
       JOIN identity.role r ON r.id = rp.role_id JOIN identity.permission p ON p.id = rp.permission_id
      WHERE r.code IN ('remover', 'partner') AND p.name = 'file.remove'`,
  );
  assert.deepEqual(marks, [{ scope_mark: 'assigned' }]);
  const { file, key } = newFile(server, name, { state: 'failed' });
  const other = newFile(server, name, { state: 'failed', practice: a2, who: 'neighbour' });
  assert.deepEqual(await giveUp(file, { who: 'ordinary' }), no('refused'));
  for (const [who, practice] of [
    // One of another practice, who names their own or that of the file.
    ['partner', a2],
    ['partner', a1],
    // One who holds both names the wrong one.
    ['head', a2],
  ] as const) {
    assert.deepEqual(await giveUp(file, { who, practice }), no('not_found'), `${who} ${practice}`);
  }
  const values = (practice: string) => [practice, file, 'failed_file_given_up'];
  for (const [who, practice] of [
    ['partner', a2],
    ['partner', a1],
    ['stranger', a1],
    ['head', a2],
  ] as const) {
    assert.equal(await direct(who, giveUpSql, values(practice)), 'check not_found', who);
  }
  assert.equal(isLive(key), true);
  assert.deepEqual(asked('SELECT id FROM files.removal'), []);

  assert.equal((await giveUp(file)).answer, 'ok');
  const theirs = await giveUp(other.file, { who: 'partner', practice: a2 });
  assert.equal(theirs.answer, 'ok');
  assert.equal(removalRow(theirs.output?.removal).practice_id, a2);
});

test('give_up: a failed file whose practice is not known is given up by nobody [FR-P4-157]', async () => {
  const { file, key, upload } = newFile(server, name, { state: 'failed' });
  server.sql(name, `DELETE FROM files.upload WHERE id = '${upload}'`);
  assert.deepEqual(await giveUp(file), no('conflict'));
  assert.equal(isLive(key), true);
});

test('give_up: a file that was given up is not checked again [FR-P4-157, FR-P4-040, ST-P4-010]', async () => {
  const begin = async (file: string): Promise<unknown> => {
    const { step, token } = takenStep(server, name, file);
    const answer = await jobs.inStep(step, token, async (tx) => ({
      value: await tx.query<Row>('SELECT outcome FROM files.check_begin($1)', [file]),
      end: 'finish',
    }));
    assert.ok('value' in answer, answer.answer);
    return answer.value[0]?.outcome;
  };
  const failed = { state: 'failed', attempts: 1, reason: 'worker_failed' };
  const [given, other] = [newFile(server, name, failed), newFile(server, name, failed)];
  assert.equal((await giveUp(given.file)).answer, 'ok');
  assert.equal(await begin(given.file), 'not_now');
  assert.equal(await begin(other.file), 'begun');
});

test('removal.list: shows the removed parts of the practice with the reason to a holder of file.remove; document.list and search show none [SR-P4-029]', async () => {
  const [first, second] = [placed({ kind: 'clinical_note' }), placed()];
  const other = placed({ practice: a2 });
  placed();
  const one = await removed(first.part, { reason: 'wrong_patient' });
  const two = await removed(second.part, { who: 'head' });
  const three = await removed(other.part, { who: 'partner', practice: a2 });
  const answer = await removals();
  assert.equal(answer.answer, 'ok');
  const listed = answer.output?.removals as Row[];
  const row = {
    practice: a1,
    page_count: 3,
    received_at: '2027-01-15T12:00:00.000Z',
    file_name: 'an invented name.pdf',
  };
  assert.deepEqual(
    listed.map(({ removed_at, ...said }) => {
      assert.ok(Math.abs(Date.parse(String(removed_at)) - Date.now()) < 300_000);
      return said;
    }),
    [
      {
        id: two,
        part: second.part,
        ...row,
        kind: null,
        reason: 'uploaded_by_mistake',
        removed_by: readers.head.account,
      },
      {
        id: one,
        part: first.part,
        ...row,
        kind: 'clinical_note',
        reason: 'wrong_patient',
        removed_by: readers.remover.account,
      },
    ],
  );
  const documents = await call('remover', 'document.list', { practice: a1, limit: 100 });
  assert.equal(documents.output?.count, 1);
  assert.deepEqual(await opened(first.part), no('not_found'));

  const idsOf = ({ output }: Answer): unknown[] =>
    (output?.removals as Row[] | undefined)?.map(({ id }) => id) ?? assert.fail('no list');
  assert.deepEqual(idsOf(await removals('head', a2)), [three]);
  assert.deepEqual(idsOf(await removals('head', a1, 1)), [two]);
  assert.equal((await removals('head', a1, 0)).answer, 'invalid_input');
  assert.equal((await removals('head', a1, 101)).answer, 'invalid_input');
  // No permission, no practice of theirs, another firm.
  assert.deepEqual(await removals('ordinary'), no('refused'));
  assert.deepEqual(await removals('partner'), no('not_found'));
  assert.equal(await direct('partner', 'SELECT id FROM files.removals_of($1, 10)', [a1]), 'denied');
  assert.notEqual((await removals('stranger')).answer, 'ok');
  assert.deepEqual(await direct('stranger', 'SELECT id FROM files.removals_of($1, 10)', [a1]), []);

  // After the restore the list is without it, and the document opens.
  assert.equal((await restore(one)).answer, 'ok');
  assert.deepEqual(idsOf(await removals()), [two]);
  assert.equal((await opened(first.part)).answer, 'ok');
});

test('remove: only a document that is ready, needs attention or failed, under the version that was seen [FR-P4-025]', async () => {
  for (const [state, word] of [
    ['waiting', 'conflict'],
    ['reading', 'conflict'],
    // The gate hides these: they answer as one that is not there.
    ['held', 'not_found'],
    ['removed', 'not_found'],
    ['quarantined', 'not_found'],
    ['replaced_by_split', 'not_found'],
    ['being_erased', 'not_found'],
  ] as const) {
    const { part } = placed({ state });
    assert.deepEqual(await remove(part), no(word), state);
    assert.equal(
      await direct('remover', removeSql, [part, 1, 'wrong_patient']),
      `check ${word}`,
      state,
    );
    assert.deepEqual(partRow(part), [state, 1]);
  }
  const bad = placed({ fileStateOk: false });
  assert.deepEqual(await remove(bad.part), no('not_found'));
  assert.equal(
    await direct('remover', removeSql, [bad.part, 1, 'wrong_patient']),
    'check not_found',
  );

  const { part } = placed();
  for (const version of [2, 7]) {
    assert.deepEqual(await remove(part, { version }), no('conflict'), String(version));
  }
  server.sql(name, `UPDATE files.part SET version = 4 WHERE id = '${part}'`);
  assert.deepEqual(await remove(part, { version: 3 }), no('conflict'));
  assert.equal(await direct('remover', removeSql, [part, null, 'wrong_patient']), 'check conflict');
  assert.deepEqual(asked('SELECT id FROM files.removal'), []);
  assert.equal((await remove(part, { version: 4 })).answer, 'ok');
  assert.deepEqual(await remove(part, { version: 5 }), no('not_found'));
});

test('remove: a reason of the list for a document, and no other [FR-P4-025]', async () => {
  const { part } = placed();
  for (const reason of ['failed_file_given_up', 'made_up', '']) {
    assert.equal((await remove(part, { reason })).answer, 'invalid_input', reason);
  }
  for (const [reason, constraint] of [
    ['failed_file_given_up', 'removal_reason_of_its_own'],
    ['made_up', 'removal_reason_code'],
  ] as const) {
    assert.equal(await direct('remover', removeSql, [part, 1, reason]), `check ${constraint}`);
  }
  assert.deepEqual(partRow(part), ['ready', 1]);
  const { file } = newFile(server, name, { state: 'failed' });
  assert.equal(
    await direct('head', giveUpSql, [a1, file, 'wrong_patient']),
    'check removal_reason_of_its_own',
  );
  const answer = await call('head', 'file.give_up', {
    practice: a1,
    received_file: file,
    reason: 'wrong_patient',
  });
  assert.equal(answer.answer, 'invalid_input');
});

test('remove and restore: only one who holds file.remove, for a practice of theirs, of a document that they may see [FR-P4-025, FR-P4-130, SR-P2-057]', async () => {
  const { part } = placed();
  assert.deepEqual(await remove(part, { who: 'ordinary' }), no('refused'));
  assert.deepEqual(await remove(part, { who: 'partner' }), no('not_found'));
  assert.deepEqual(await remove(part, { who: 'partner', practice: a2 }), no('not_found'));
  assert.deepEqual(await remove(part, { who: 'head', practice: a2 }), no('not_found'));
  assert.deepEqual(await remove(part, { who: 'head', practice: null }), no('not_found'));
  assert.notEqual((await remove(part, { who: 'stranger' })).answer, 'ok');
  // The functions ask the same, whatever asked before them.
  const file = newFile(server, name, { state: 'failed' });
  const gone = await removed(placed().part);
  for (const [sql, values] of [
    [removeSql, [part, 1, 'wrong_patient']],
    [restoreSql, [gone]],
    [giveUpSql, [a1, file.file, 'failed_file_given_up']],
    ['SELECT * FROM files.removals_of($1, 10)', [a1]],
  ] as const) {
    // One who holds no such permission, and one who holds it for what is their own.
    for (const who of ['manager', 'helper'] as const) {
      assert.equal(await direct(who, sql, [...values]), 'denied', `${who} ${sql}`);
    }
  }
  for (const who of ['partner', 'stranger'] as const) {
    assert.equal(await direct(who, removeSql, [part, 1, 'wrong_patient']), 'check not_found', who);
  }
  assert.deepEqual(partRow(part), ['ready', 1]);

  const removal = await removed(part);
  assert.deepEqual(await restore(removal, { who: 'ordinary' }), no('refused'));
  assert.deepEqual(await restore(removal, { who: 'partner', practice: a2 }), no('not_found'));
  assert.deepEqual(await restore(removal, { who: 'head', practice: a2 }), no('not_found'));
  assert.deepEqual(await restore(randomUUID()), no('not_found'));
  for (const who of ['partner', 'stranger'] as const) {
    assert.equal(await direct(who, restoreSql, [removal]), 'check not_found', who);
  }
  assert.deepEqual(partRow(part), ['removed', 2]);
  // Another holder brings it back as well as the one who removed it.
  assert.equal((await restore(removal, { who: 'head' })).answer, 'ok');
  const { removed_by, restored_by } = removalRow(removal);
  assert.deepEqual([removed_by, restored_by], [readers.remover.account, readers.head.account]);
});

test('remove: a document of a restricted kind stays closed to one who may not see it, before and after [FR-P4-130, FR-P4-131]', async () => {
  const contract = placed({ kind: 'insurer_contract', restricted: 'insurer_contract' });
  for (const who of ['remover', 'head'] as const) {
    assert.deepEqual(await remove(contract.part, { who }), no('not_found'), who);
  }
  // As one who may see it removes it.
  const removal = randomUUID();
  server.sql(
    name,
    `UPDATE files.part SET state = 'removed', version = 2 WHERE id = '${contract.part}';
     INSERT INTO files.removal (id, firm_id, practice_id, part_id, reason_code, state_before, removed_by, state)
     VALUES ('${removal}', '${firmA}', '${a1}', '${contract.part}', 'wrong_patient', 'ready',
             '${readers.head.account}', 'hidden');`,
  );
  for (const who of ['remover', 'head'] as const) {
    assert.deepEqual(await restore(removal, { who }), no('not_found'), who);
    assert.deepEqual((await removals(who)).output, { removals: [] }, who);
  }
});

test('removal: file.remove for assigned practices, all of them, reaches no document of the firm, whatever else is held for the firm [FR-P4-025, FR-P4-153, FR-P2-022, SR-P2-057]', async () => {
  const reference = { practice: null, kind: 'insurer_reference_document' };
  const [manual, other] = [placed(reference).part, placed(reference).part];
  const gone = await removed(other, { who: 'head', practice: null });
  assert.notEqual((await remove(manual, { who: 'caretaker', practice: null })).answer, 'ok');
  assert.notEqual((await restore(gone, { who: 'caretaker', practice: null })).answer, 'ok');
  assert.notEqual((await removals('caretaker', null)).answer, 'ok');
  // The functions ask how far the permission reaches, whatever asked before them.
  for (const [sql, values] of [
    [removeSql, [manual, 1, 'wrong_patient']],
    [restoreSql, [gone]],
    ['SELECT * FROM files.removals_of($1, 10)', [null]],
  ] as const) {
    assert.equal(await direct('caretaker', sql, [...values]), 'denied', sql);
  }
  assert.deepEqual(
    [partRow(manual), partRow(other)],
    [
      ['ready', 1],
      ['removed', 2],
    ],
  );
  // They see the manual, and remove, list and restore what is of a practice.
  for (const practice of [a1, a2]) {
    const removal = await removed(placed({ practice }).part, { who: 'caretaker', practice });
    const list = (await removals('caretaker', practice)).output?.removals as Row[];
    assert.deepEqual(
      list.map(({ id }) => id),
      [removal],
    );
    assert.equal((await restore(removal, { who: 'caretaker', practice })).answer, 'ok');
  }
});

test('remove: a document of the firm is removed, listed and restored by one who holds the permissions for the firm [FR-P4-025, FR-P4-153]', async () => {
  const manual = placed({ practice: null, kind: 'insurer_reference_document' });
  assert.notEqual((await remove(manual.part, { practice: null })).answer, 'ok');
  const removal = await removed(manual.part, { who: 'head', practice: null });
  assert.equal(removalRow(removal).practice_id, null);
  // Beside it, out of use too: one of several practices, one of a practice, and a failed file.
  const several = placed();
  await removed(several.part);
  server.sql(
    name,
    `UPDATE files.part SET practice_id = NULL, practice_count = 2 WHERE id = '${several.part}';
     UPDATE files.removal SET practice_id = NULL WHERE part_id = '${several.part}';`,
  );
  const ofPractice = await removed(placed().part);
  await giveUp(newFile(server, name, { state: 'failed' }).file);
  const list = (await removals('head', null)).output?.removals as Row[];
  assert.deepEqual(
    list.map(({ id, practice, kind }) => [id, practice, kind]),
    [[removal, null, 'insurer_reference_document']],
  );
  assert.deepEqual(
    ((await removals('head', a1)).output?.removals as Row[]).map(({ id }) => id),
    [ofPractice],
  );
  // Those of the firm are for one who holds the permission for the firm.
  assert.notEqual((await removals('remover', null)).answer, 'ok');
  assert.deepEqual(await restore(removal, { who: 'head', practice: null }), {
    answer: 'ok',
    output: { part: manual.part, state: 'ready' },
  });
  assert.deepEqual(
    events().find(({ outcome }) => outcome === 'done'),
    {
      action: 'part.removed',
      outcome: 'done',
      practice: null,
      type: null,
      record: null,
      detail: {
        part: manual.part,
        reason: 'uploaded_by_mistake',
        state_before: 'ready',
        file_unlive: true,
      },
    },
  );
});

test('removal: the four events with their details, and none of them, no log line and no refusal holds a file name [SR-P4-043, SR-P4-028, FR-P3-033]', async () => {
  const { parts } = sealed([{ state: 'needs_attention' }, {}]);
  const [one, other] = parts as [string, string];
  const { file } = newFile(server, name, { state: 'failed' });
  const removal = await removed(one, { reason: 'wrong_patient' });
  await removed(other);
  await removals();
  await restore(removal);
  await giveUp(file);
  await restore(removal);
  const of = { outcome: 'done', practice: a1 };
  assert.deepEqual(events(), [
    {
      action: 'part.removed',
      ...of,
      type: 'part',
      record: one,
      detail: {
        part: one,
        reason: 'wrong_patient',
        state_before: 'needs_attention',
        file_unlive: false,
      },
    },
    {
      action: 'part.removed',
      ...of,
      type: 'part',
      record: other,
      detail: {
        part: other,
        reason: 'uploaded_by_mistake',
        state_before: 'ready',
        file_unlive: true,
      },
    },
    { action: 'removal.listed', ...of, type: null, record: null, detail: { parts: [other, one] } },
    {
      action: 'part.restored',
      ...of,
      type: 'removal',
      record: removal,
      detail: { part: one, state: 'needs_attention' },
    },
    {
      action: 'file.given_up',
      ...of,
      type: 'received_file',
      record: file,
      detail: { received_file: file, practice: a1, reason: 'failed_file_given_up' },
    },
    {
      action: 'part.restored',
      outcome: 'refused',
      practice: a1,
      type: 'removal',
      record: removal,
      detail: null,
    },
  ]);
  assert.ok(!JSON.stringify(events()).includes('invented name'));
  assert.ok(!lines.some((line) => line.includes('invented name')));
});

test('removal: an act that is sent again is done once and answers the same [SR-P4-021, ADR-040]', async () => {
  const { part } = placed();
  const key = randomUUID();
  const input = { practice: a1, part, version: 1, reason: 'wrong_patient' };
  const madeOf = (made: unknown) => ({ answer: 'ok', replayed: true, made });
  const first = await call('remover', 'part.remove', input, key);
  assert.equal(first.answer, 'ok');
  assert.deepEqual(await call('remover', 'part.remove', input, key), madeOf(first.output));
  assert.equal(asked('SELECT id FROM files.removal').length, 1);
  const back = { practice: a1, removal: first.output?.removal };
  const again = randomUUID();
  const restored = await call('remover', 'part.restore', back, again);
  assert.deepEqual(restored.output, { part, state: 'ready' });
  assert.deepEqual(await call('remover', 'part.restore', back, again), madeOf(restored.output));
  assert.deepEqual(partRow(part), ['ready', 3]);
  const { file } = newFile(server, name, { state: 'failed' });
  const third = randomUUID();
  const given = { practice: a1, received_file: file, reason: 'failed_file_given_up' };
  const up = await call('head', 'file.give_up', given, third);
  assert.equal(up.answer, 'ok');
  assert.deepEqual(await call('head', 'file.give_up', given, third), madeOf(up.output));
});

type Held = [table: string, id: string];
/** Which of these rows somebody holds: one that is held is skipped. */
const heldOf = (all: Held[]): boolean[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT json_build_array(${all
        .map(
          ([table, id]) =>
            `NOT EXISTS (SELECT FROM (SELECT FROM files.${table} WHERE id = '${id}' FOR UPDATE SKIP LOCKED) t)`,
        )
        .join(', ')})`,
    ),
  ) as boolean[];
const waiting = (many: number) => (): boolean =>
  server.sql(
    name,
    `SELECT count(*) FROM pg_stat_activity WHERE datname = '${name}' AND wait_event_type = 'Lock'`,
  ) === String(many);

test('locks: a removal, a restore and a give-up hold the live key, then the file, then the document [ADR-055, FR-P4-040]', async () => {
  server.sql(
    name,
    `CREATE FUNCTION files.hold_row(of regclass, id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
       AS $$ BEGIN EXECUTE format('SELECT 1 FROM %s WHERE id = $1 FOR UPDATE', of) USING id; END $$;
     GRANT EXECUTE ON FUNCTION files.hold_row TO rcm_application;`,
  );
  const gone = placed();
  const removal = await removed(gone.part);
  const { part, key, file } = placed();
  const failed = newFile(server, name, { state: 'failed' });
  const acts: [string, unknown[], Record<string, string>][] = [
    [
      removeSql,
      [part, 1, 'wrong_patient'],
      { received_file_live_key: key, received_file: file, part },
    ],
    [
      restoreSql,
      [removal],
      { received_file_live_key: gone.key, received_file: gone.file, part: gone.part },
    ],
    [
      giveUpSql,
      [a1, failed.file, 'failed_file_given_up'],
      { received_file_live_key: failed.key, received_file: failed.file },
    ],
  ];
  const token = readerToken('head');
  for (const [sql, values, rowsOf] of acts) {
    const every = Object.entries(rowsOf);
    // It waits at each in turn, and has not taken a later one while it does.
    for (const [at, [table, id]] of every.entries()) {
      let act: Promise<unknown> | undefined;
      await db.inScope(token, async (tx) => {
        await tx.query('SELECT files.hold_row($1, $2)', [`files.${table}`, id]);
        act = db.inScope(token, async (inner) => {
          await inner.query(sql, values);
          throw new Error('thrown away');
        });
        act.catch(() => undefined);
        await until(`the act waits for ${table}`, 20, waiting(1));
        assert.deepEqual(
          heldOf(every),
          every.map((_, other) => other <= at),
          `${sql} at ${table}`,
        );
      });
      await assert.rejects(act ?? assert.fail(), /thrown away/);
    }
    // And holds all of them until it ends.
    await db.inScope(token, async (tx) => {
      await tx.query(sql, values);
      assert.deepEqual(
        heldOf(every),
        every.map(() => true),
        sql,
      );
    });
  }
  server.sql(name, 'DROP FUNCTION files.hold_row');
});

test('remove: of two at once the second waits and is a conflict; with one document each the last ends the key [FR-P4-025, FR-P4-040]', async () => {
  /** Both in transactions side by side: the second begins while the first is not committed. */
  const both = async (first: unknown[], second: unknown[]): Promise<unknown> => {
    let other: Promise<unknown> | undefined;
    await db.inScope(readerToken('remover'), async (tx) => {
      await tx.query(removeSql, first);
      other = direct('remover', removeSql, second);
      await until('the second waits', 20, waiting(1));
    });
    return other;
  };
  const { part } = placed();
  assert.equal(
    await both([part, 1, 'wrong_patient'], [part, 1, 'wrong_patient']),
    'check conflict',
  );
  assert.equal(asked('SELECT id FROM files.removal').length, 1);

  // One that says the version that the other is about to give it is as late.
  const next = placed();
  assert.equal(
    await both([next.part, 1, 'wrong_patient'], [next.part, 2, 'wrong_patient']),
    'check conflict',
  );

  const { parts, key } = sealed([{}, {}]);
  const [row] = (await both([parts[0], 1, 'wrong_patient'], [parts[1], 1, 'wrong_patient'])) as [
    Row,
  ];
  assert.equal(row.file_now_unlive, true);
  assert.equal(isLive(key), false);
});

test('remove: a document that another act closes to its remover in between is not removed [FR-P4-130, FR-P4-132]', async () => {
  const { part } = placed();
  let removal: Promise<unknown> | undefined;
  await db.inScope(readerToken('sorter'), async (tx) => {
    await tx.query(`SELECT files.kind_decide($1, 'insurer_contract', 'corrected')`, [part]);
    // The version that the document will have, guessed.
    removal = direct('remover', removeSql, [part, 2, 'wrong_patient']);
    await until('the removal waits', 20, waiting(1));
  });
  assert.equal(await removal, 'check conflict');
  assert.deepEqual(partRow(part), ['ready', 2]);
});

test('restore: of two at once the second waits and is a conflict [FR-P4-124]', async () => {
  const removal = await removed(placed().part);
  let second: Promise<unknown> | undefined;
  await db.inScope(readerToken('remover'), async (tx) => {
    await tx.query(restoreSql, [removal]);
    second = direct('head', restoreSql, [removal]);
    await until('the second waits', 20, waiting(1));
  });
  assert.equal(await second, 'check conflict');
  assert.equal(removalRow(removal).version, 2);

  // Also when the document is out of use again by then, under another removal.
  const { part } = placed();
  const first = await removed(part);
  await db.inScope(readerToken('remover'), async (tx) => {
    await tx.query(restoreSql, [first]);
    await tx.query(removeSql, [part, 3, 'wrong_patient']);
    second = direct('head', restoreSql, [first]);
    await until('the second waits', 20, waiting(1));
  });
  assert.equal(await second, 'check conflict');
  assert.deepEqual(partRow(part), ['removed', 4]);
});

test('removal: the functions serve the scope of the staff, and no other [SR-P4-029, LD-202]', async () => {
  const { part } = placed();
  const gone = await removed(placed().part);
  const { file } = newFile(server, name, { state: 'failed' });
  const under = (kind: string, asks: string): string =>
    server.sql(
      name,
      `BEGIN;
       DO $$ BEGIN PERFORM platform.scope_write('${firmA}', '${readers.head.account}', '${kind}', 'person', true, '{}',
         '{file.remove,file.view}', '{firm,firm}', ${['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL'}, 'file.check'); END $$;
       SET LOCAL ROLE rcm_application;
       SELECT count(*) FROM ${asks};
       ROLLBACK;`,
    );
  for (const asks of [
    `files.part_remove('${part}', 1, 'wrong_patient')`,
    `files.part_restore('${String(gone)}')`,
    `files.file_give_up('${a1}', '${file}', 'failed_file_given_up')`,
    `files.removals_of('${a1}', 10)`,
  ]) {
    assert.match(under('staff', asks), /\b1\b/, asks);
    for (const kind of ['portal', 'operator', 'job', 'platform', 'link']) {
      assert.throws(
        () => under(kind, asks),
        /files are removed by a person who may/,
        `${asks} ${kind}`,
      );
    }
    assert.throws(
      () => server.sql(name, `SET ROLE rcm_application; SELECT count(*) FROM ${asks}`),
      /files are removed by a person who may/,
      asks,
    );
    assert.throws(
      () => server.sql(name, `SET ROLE ${jobLogin}; SELECT count(*) FROM ${asks}`),
      /permission denied for function/,
      asks,
    );
  }
});

test('removal table: no login holds a right on it, and a row holds the words and the pairs of its rules [SR-P4-029, FR-P4-025]', () => {
  assert.equal(
    server.sql(
      name,
      `SELECT count(*) FROM pg_roles r
        CROSS JOIN unnest('{SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER}'::text[]) AS p (kind)
        WHERE r.rolcanlogin AND NOT r.rolsuper
          AND (has_table_privilege(r.oid, 'files.removal', p.kind)
               OR CASE WHEN p.kind IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                       THEN has_any_column_privilege(r.oid, 'files.removal', p.kind) ELSE false END)`,
    ),
    '0',
  );
  const right: Row = {
    firm_id: firmA,
    practice_id: a1,
    part_id: randomUUID(),
    reason_code: 'wrong_patient',
    state_before: 'ready',
    removed_by: readers.remover.account,
    state: 'hidden',
  };
  const add = (more: Row): string => {
    const row = Object.entries({ ...right, ...more });
    return `INSERT INTO files.removal (${row.map(([column]) => column).join(', ')})
            VALUES (${row.map(([, value]) => orNull(value as string | null)).join(', ')})`;
  };
  const refusedBy = (sql: string): string | null => {
    try {
      server.sql(name, `BEGIN; ${sql}; ROLLBACK;`);
      return null;
    } catch (error) {
      return /constraint "(\w+)"|column "(\w+)"/.exec(String(error))?.slice(1).find(Boolean) ?? '';
    }
  };
  const file = {
    part_id: null,
    received_file_id: randomUUID(),
    reason_code: 'failed_file_given_up',
  };
  const back = { restored_by: readers.head.account, restored_at: '2027-01-16T00:00:00Z' };
  for (const [more, constraint] of [
    [{}, null],
    [{ ...file, practice_id: null, state_before: 'failed' }, null],
    [{ state: 'restored', ...back }, null],
    [{ reason_code: 'made_up' }, 'removal_reason_code'],
    [{ state_before: 'waiting' }, 'removal_state_before'],
    [{ state: 'erased' }, 'removal_state'],
    [{ version: '0' }, 'removal_version'],
    [{ part_id: null }, 'removal_of_one'],
    [{ received_file_id: randomUUID(), reason_code: 'failed_file_given_up' }, 'removal_of_one'],
    [{ reason_code: 'failed_file_given_up' }, 'removal_reason_of_its_own'],
    [{ ...file, reason_code: 'wrong_patient' }, 'removal_reason_of_its_own'],
    [{ state: 'restored' }, 'removal_restored'],
    [{ state: 'restored', restored_by: readers.head.account }, 'removal_restored'],
    [back, 'removal_restored'],
    [{ practice_id: b1 }, 'removal_practice'],
    [{ removed_by: readers.foreign.account }, 'removal_account'],
    [
      { state: 'restored', ...back, restored_by: readers.foreign.account },
      'removal_restored_account',
    ],
    [{ removed_by: null }, 'removed_by'],
  ] as [Row, string | null][]) {
    assert.equal(refusedBy(add(more)), constraint, JSON.stringify(more));
  }
  // Out of use once at a time, and again after a restore.
  assert.equal(refusedBy(`${add({})}; ${add({})}`), 'removal_hidden_once');
  assert.equal(refusedBy(`${add({ state: 'restored', ...back })}; ${add({})}`), null);
  const declared = tables.find((table) => table.name === 'files.removal');
  assert.deepEqual(declared, {
    name: 'files.removal',
    kind: 'editable',
    shape: { by: 'none' },
    rights: {},
    ownerReads: [{ owner: 'rcm_owner_files', columns: 'all' }],
    ownerChanges: ['rcm_owner_files'],
    dataClass: 'C4',
    erase: { kept: 'identifiers, counts and codes only (P4 section 4)' },
    export: true,
    text: { reason_code: 'code', state_before: 'code', state: 'code' },
  });
});
