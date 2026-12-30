import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, beforeEach, test } from 'node:test';
import { catalogue, rows, stepKindList, stepKindRows, stepKinds } from '@rcm/catalogue';
import { DatabaseError, openDatabase, type Act, type StepDatabase } from '@rcm/data';
import { dispatcher, unrecordedTo } from '@rcm/dispatcher';
import { createLogger } from '@rcm/logger';
import { directoryStore } from '@rcm/object-store';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import { discardObject, fileActions, fileOperations, placeNotKnown } from './index.ts';
import { memoryKeys } from './test-support/memory-keys.ts';
import { memoryHashKeys, testQuarantine } from './test-support/quarantine.ts';
import {
  jobLogin,
  keyedHash,
  newFile,
  objectSql,
  partOf,
  plainHash,
  takenStep,
  type TestFile,
  type WantedFile,
} from './test-support/stages.ts';
import {
  a1,
  a2,
  b1,
  firmA,
  firmB,
  people,
  uploadsSql,
  type Person,
} from './test-support/uploads.ts';

const server = startServer();
const folder = mkdtempSync(join(tmpdir(), 'rcm-stages-'));
mkdirSync(join(folder, 'store'));
mkdirSync(join(folder, 'quarantine'));
const store = directoryStore(join(folder, 'store'));
let name: string;
let jobs: StepDatabase;
const lines: string[] = [];
const logger = createLogger({ service: 'test', build: 'dev' }, (line) => void lines.push(line));

const registry = (() => {
  const made = catalogue(
    fileOperations({
      store,
      keys: memoryKeys(),
      hashKeys: memoryHashKeys(),
      quarantine: testQuarantine(join(folder, 'quarantine')),
      acceptedHashes: null,
      whereFrom: placeNotKnown,
      logger,
    }),
    fileActions,
  );
  assert.ok(made.ok, made.ok ? '' : made.problems.join('\n'));
  return made;
})();

before(async () => {
  name = await productDatabase(server);
  server.sql(name, uploadsSql);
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
  jobs = openDatabase({
    connectionString: pooler.url(name, jobLogin),
    tables,
    connections: 3,
    onUnrecorded: unrecordedTo(logger),
  });
});
beforeEach(() => {
  lines.length = 0;
  server.sql(
    name,
    `DELETE FROM files.part; DELETE FROM files.refused_file_record;
     DELETE FROM files.received_file; DELETE FROM files.received_file_live_key;
     DELETE FROM files.upload; DELETE FROM files.stored_object;
     DELETE FROM queue.step; DELETE FROM identity.job_practice; DELETE FROM identity.job;
     DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record; DELETE FROM audit.event;`,
  );
});
after(async () => {
  await jobs.end();
  rmSync(folder, { recursive: true, force: true });
  server.stop();
});

type Row = Record<string, unknown>;
type Detail = Record<string, string | number>;
const rowsOf = (table: string, order = 'id'): Row[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(t ORDER BY t.${order}), '[]') FROM files.${table} t`,
    ),
  ) as Row[];
const fileRow = (id: string): Row | undefined =>
  rowsOf('received_file').find((row) => row.id === id);
/** What a stage is made of: the state, how often the check failed, and why it is so. */
const stageOf = (id: string): unknown[] => {
  const row = fileRow(id);
  return [row?.state, row?.failed_attempts, row?.reason, row?.version];
};

const calls = {
  begin: 'SELECT * FROM files.check_begin($1)',
  object: 'SELECT * FROM files.check_object($1)',
  record: 'SELECT files.object_record($1, $2, $3, $4, $5, $6) AS object',
  wait: 'SELECT files.check_wait($1, $2) AS outcome',
  fail: 'SELECT * FROM files.check_fail($1, $2)',
  refuse: 'SELECT * FROM files.check_refuse($1, $2)',
  seal: 'SELECT * FROM files.check_seal($1, $2, $3)',
};
type Name = keyof typeof calls;
interface By {
  who?: Person;
  practice?: string;
}

/** One function in a step of its own, whose transaction commits: the one row that it answers. */
async function ask(of: Name, file: string, more: unknown[] = [], by: By = {}): Promise<Row> {
  const { step, token } = takenStep(server, name, file, by);
  const answer = await jobs.inStep(step, token, async (tx) => ({
    value: await tx.query<Row>(calls[of], [file, ...more]),
    end: 'finish',
  }));
  assert.ok('value' in answer, answer.answer);
  const [row, ...others] = answer.value;
  assert.ok(row);
  assert.deepEqual(others, []);
  return row;
}
/** The kind and the code of what the database refused with. */
async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'done';
  } catch (error) {
    if (!(error instanceof DatabaseError)) throw error;
    return [error.kind, error.code, error.constraint].filter((part) => part !== null).join(' ');
  }
}
const placed = (wanted: WantedFile = {}): TestFile => newFile(server, name, wanted);
const part = (number: number, more: Row = {}, practice?: string): Row =>
  partOf(server, name, number, more, practice);
const sealing = (...parts: Row[]): unknown[] => ['pdf', JSON.stringify(parts)];
/** What each function that ends a check is given beside the file. */
const right: Record<Exclude<Name, 'begin' | 'object' | 'record'>, () => unknown[]> = {
  wait: () => ['scanner_down'],
  fail: () => ['worker_failed'],
  refuse: () => ['failed_scan'],
  seal: () => sealing(part(1)),
};
const ends = Object.keys(right) as (keyof typeof right)[];

/** Asks for the constraint or the column that refused what a superuser writes, or null. */
function refusedBy(sql: string): string | null {
  try {
    server.sql(name, `BEGIN; ${sql}; ROLLBACK;`);
    return null;
  } catch (error) {
    return /constraint "(\w+)"|column "(\w+)"/.exec(String(error))?.slice(1).find(Boolean) ?? '';
  }
}
const quoted = (value: string | number | boolean | object | null): string =>
  value === null
    ? 'NULL'
    : `'${typeof value === 'object' ? JSON.stringify(value) : String(value)}'`;
type Written = Record<string, string | number | boolean | object | null>;
const insertOf = (table: string, row: Written): string =>
  `INSERT INTO ${table} (${Object.keys(row).join(', ')})
   VALUES (${Object.values(row).map(quoted).join(', ')})`;

test('stages: received, checking, sealed, failed with its reason and waiting with its reason are the states a file passes, and no other change is possible [FR-P4-010]', async () => {
  const { file, object } = placed();
  assert.deepEqual(stageOf(file), ['received', 0, null, 1]);
  const begun = {
    outcome: 'begun',
    object,
    size: '100',
    practice: a1,
    account: people.biller.account,
    file_name: 'an invented name.pdf',
  };
  assert.deepEqual(await ask('begin', file), begun);
  assert.deepEqual(stageOf(file), ['checking', 0, null, 2]);

  assert.deepEqual(await ask('wait', file, ['scanner_down']), { outcome: 'waiting' });
  assert.deepEqual(stageOf(file), ['waiting', 0, 'scanner_down', 3]);
  assert.deepEqual(await ask('begin', file), begun);
  assert.deepEqual(stageOf(file), ['checking', 0, null, 4]);
  await ask('wait', file, ['signatures_old']);
  assert.deepEqual(stageOf(file), ['waiting', 0, 'signatures_old', 5]);
  await ask('begin', file);

  assert.deepEqual(await ask('fail', file, ['worker_failed']), { outcome: 'failed', attempts: 1 });
  assert.deepEqual(stageOf(file), ['failed', 1, 'worker_failed', 7]);
  assert.deepEqual(await ask('begin', file), begun);
  assert.deepEqual(stageOf(file), ['checking', 1, null, 8]);

  assert.deepEqual(await ask('seal', file, sealing(part(1))), { outcome: 'sealed', made: 1 });
  assert.deepEqual(stageOf(file), ['sealed', 1, null, 9]);

  // The words of a reason are those of the one who gives it.
  const other = placed({ state: 'checking' });
  for (const [of, given] of [
    ['wait', ['worker_failed']],
    ['wait', ['reader_down']],
    ['wait', [null]],
    ['fail', ['scanner_down']],
    ['fail', [null]],
    ['refuse', ['made_up']],
    ['refuse', [null]],
    // A file that these are said of is good, or nobody knows yet: it is never destroyed.
    ['refuse', ['scanner_down']],
    ['refuse', ['signatures_old']],
    ['refuse', ['over_plan_limit']],
    ['refuse', ['reader_down']],
    ['refuse', ['worker_failed']],
    ['refuse', ['card_data']],
    ['refuse', ['failed_later_scan']],
    ['refuse', ['confidence_low']],
  ] as const) {
    assert.equal(
      await refusal(ask(of, other.file, [...given])),
      'check 23514',
      `${of} ${given.join()}`,
    );
  }
  assert.deepEqual(stageOf(other.file), ['checking', 0, null, 1]);
  assert.deepEqual(rowsOf('refused_file_record'), []);
  const refusals = ['not_a_kind', 'kind_not_yet_accepted', 'over_limit', 'failed_scan'];
  for (const reason of [...refusals, 'scan_partial']) {
    const { file: bad } = placed({ state: 'checking' });
    assert.equal((await ask('refuse', bad, [reason])).outcome, 'refused', reason);
    assert.equal(fileRow(bad), undefined);
  }
});

test('stages: check_begin begins what is received, waiting or failed fewer than 3 times, and nothing else [FR-P4-010, ST-P4-010]', async () => {
  for (const [state, attempts, reason, outcome] of [
    ['received', 0, null, 'begun'],
    ['waiting', 2, 'scanner_down', 'begun'],
    ['failed', 0, 'worker_failed', 'begun'],
    ['failed', 1, 'worker_failed', 'begun'],
    ['failed', 2, 'worker_failed', 'begun'],
    ['failed', 3, 'worker_failed', 'needs_person'],
    ['failed', 4, 'worker_failed', 'needs_person'],
    // Its step was lost on the way, and there is no other that checks it.
    ['checking', 0, null, 'begun'],
    ['checking', 2, null, 'begun'],
    ['sealed', 0, null, 'not_now'],
    ['held_unread', 0, null, 'not_now'],
    ['to_be_sorted', 0, null, 'not_now'],
    ['quarantined', 0, 'failed_later_scan', 'not_now'],
    ['being_erased', 0, null, 'not_now'],
  ] as const) {
    const { file, object } = placed({ state, attempts, reason });
    const answer = await ask('begin', file);
    const isBegun = outcome === 'begun';
    assert.deepEqual(
      [answer.outcome, answer.object, answer.practice],
      isBegun ? [outcome, object, a1] : [outcome, null, null],
      `${state} ${String(attempts)}`,
    );
    assert.deepEqual(
      stageOf(file),
      isBegun ? ['checking', attempts, null, 2] : [state, attempts, reason, 1],
    );
  }
});

test('stages: three failures leave the file to a person [ST-P4-010]', async () => {
  const { file } = placed();
  for (const attempts of [1, 2, 3]) {
    assert.equal((await ask('begin', file)).outcome, 'begun');
    assert.deepEqual(await ask('fail', file, ['worker_failed']), { outcome: 'failed', attempts });
  }
  assert.equal((await ask('begin', file)).outcome, 'needs_person');
  assert.deepEqual(stageOf(file).slice(0, 3), ['failed', 3, 'worker_failed']);
});

test('stages: check_refuse leaves the refused-file record with the keyed hash, the size and the uploader, and the row and the live key are gone [FR-P4-035]', async () => {
  const refused = placed({ state: 'checking', bytes: 99 });
  const other = placed();
  const live = rowsOf('received_file_live_key').find(({ id }) => id === refused.key);
  assert.equal(live?.content_hash, keyedHash(99));
  assert.deepEqual(await ask('refuse', refused.file, ['failed_scan']), {
    outcome: 'refused',
    object: refused.object,
  });
  const [record, ...others] = rowsOf('refused_file_record');
  assert.ok(record);
  assert.deepEqual(others, []);
  const { id, refused_at, ...said } = record;
  assert.match(String(id), /^[0-9a-f-]{36}$/);
  assert.ok(Math.abs(Date.parse(String(refused_at)) - Date.now()) < 300_000);
  assert.deepEqual(said, {
    firm_id: firmA,
    content_hash: keyedHash(99),
    size: 100,
    reason: 'failed_scan',
    account_id: people.biller.account,
  });
  assert.deepEqual(
    rowsOf('received_file').map((row) => row.id),
    [other.file],
  );
  assert.deepEqual(
    rowsOf('received_file_live_key').map((row) => row.id),
    [other.key],
  );
});

test('stages: after a refusal the row of the object stays, owned by nothing, and its bytes are not in the store [FR-P4-035]', async () => {
  const { file, object } = placed({ state: 'checking' });
  const [row] = rowsOf('stored_object');
  assert.ok(row);
  const location = String(row.location);
  await store.put(location, Readable.from([Uint8Array.of(1, 2, 3)]));
  const { object: answered } = await ask('refuse', file, ['not_a_kind']);
  const released: string[] = [];
  const discard = (): Promise<void> =>
    discardObject(
      {
        store,
        keys: {
          release: ({ reference }) => (released.push(reference), Promise.resolve({ ok: true })),
        },
      },
      {
        firm: firmA,
        practice: null,
        objectToken: String(row.object_token),
        reference: String(row.key_reference),
        actor: { user: people.biller.account },
      },
    );
  await discard();
  // Whoever is not sure that it was done does it again.
  await discard();
  assert.equal(answered, object);
  assert.deepEqual(
    rowsOf('stored_object').map(({ id }) => id),
    [object],
  );
  assert.deepEqual(rowsOf('received_file'), []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(released, [row.key_reference, row.key_reference]);
});

test('stages: the refusal of one of two receipts of the same bytes takes its own key and leaves the other [FR-P4-035, FR-P4-040]', async () => {
  const first = placed({ state: 'checking', bytes: 500, isLive: false });
  const second = placed({ bytes: 500, earlier: first.key });
  assert.equal(fileRow(second.file)?.earlier_receipt_id, first.key);
  assert.equal((await ask('refuse', first.file, ['failed_scan'])).outcome, 'refused');
  assert.deepEqual(
    rowsOf('received_file_live_key').map(({ id, is_live }) => [id, is_live]),
    [[second.key, true]],
  );
  const left = fileRow(second.file);
  // What it was linked to is not there any more.
  assert.deepEqual([left?.earlier_receipt_id, left?.state], [null, 'received']);
});

test("stages: check_seal with two parts makes two rows of the upload's practice, each waiting for the reader, and the file sealed with its kind [FR-P4-050]", async () => {
  const { file, key } = placed({ state: 'checking', practice: a2, who: 'neighbour' });
  const [one, two] = [part(1, {}, a2), part(2, { page_count: null, file_name: null }, a2)];
  assert.deepEqual(
    await ask('seal', file, ['zip', JSON.stringify([two, one])], {
      who: 'neighbour',
      practice: a2,
    }),
    { outcome: 'sealed', made: 2 },
  );
  assert.deepEqual([fileRow(file)?.state, fileRow(file)?.file_kind], ['sealed', 'zip']);
  const made = rowsOf('part', 'number');
  const same = {
    firm_id: firmA,
    practice_id: a2,
    practice_count: 0,
    practices_resolved: true,
    receipt_id: key,
    received_file_id: file,
    split_from_id: null,
    origin: 'upload',
    origin_account_id: people.neighbour.account,
    origin_connection_id: null,
    received_file_hash: keyedHash(7),
    page_range: null,
    is_share_of_transfer: false,
    transfer_trace_number: null,
    document_kind: null,
    restricted_kind: null,
    is_protected: false,
    file_state_ok: true,
    // Received at 23:30 in UTC on this day.
    retention_start: '2027-01-15',
    failed_attempts: 0,
    reason: 'reader_down',
    state: 'waiting',
    version: 1,
  };
  assert.deepEqual(
    made.map(({ token, received_at, ...row }) => {
      assert.match(String(token), /^[0-9a-f-]{36}$/);
      assert.equal(Date.parse(String(received_at)), Date.parse('2027-01-15T23:30:00Z'));
      return row;
    }),
    [
      {
        ...same,
        id: one.id,
        number: 1,
        content_hash: plainHash(1),
        byte_ranges: { method: 'stored', ranges: [[0, 50]] },
        page_count: 3,
        file_name: 'invented 1.pdf',
        object: one.object,
      },
      {
        ...same,
        id: two.id,
        number: 2,
        content_hash: plainHash(2),
        byte_ranges: { method: 'stored', ranges: [[50, 100]] },
        page_count: null,
        file_name: null,
        object: two.object,
      },
    ],
  );
});

test('stages: a seal is of parts that are there, of the firm and each of its own number, or it is not made [FR-P4-050, NFR-ISO]', async () => {
  const { file, object: ofTheFile } = placed({ state: 'checking' });
  const twice = part(3);
  /** A part whose object is another than its own, as the arguments of its row say. */
  const withObject = (type: string, firm: string, practice: string | null, owner?: string) => {
    const [id, object] = [randomUUID(), randomUUID()];
    server.sql(name, objectSql(object, type, owner ?? id, firm, practice));
    return sealing(part(1, { id, object }));
  };
  for (const [given, said] of [
    [sealing(), 'check 23514'],
    [['pdf', null], 'check 23514'],
    [['pdf', '{}'], 'check 23514'],
    [sealing(part(1), part(1)), 'unique 23505 part_number_once'],
    [sealing(part(0)), 'check 23514 part_number'],
    [sealing(part(1, { number: null })), 'check 23502'],
    [sealing(part(1, { object: randomUUID() })), 'check 23514'],
    [sealing(part(1, { object: null })), 'check 23514'],
    [sealing(part(1, { id: null })), 'check 23514'],
    // The object of a part is its own: with the bytes of the file, or of another part, it
    // would lose them when that one is erased.
    [sealing(part(1, { object: ofTheFile })), 'check 23514'],
    [sealing(part(1, { id: file, object: ofTheFile })), 'check 23514'],
    [sealing(part(1), part(2, { object: part(3).object })), 'check 23514'],
    [sealing(twice, { ...twice, id: randomUUID(), number: 4 }), 'check 23514'],
    [withObject('part', firmA, a1, randomUUID()), 'check 23514'],
    [withObject('received_file', firmA, a1), 'check 23514'],
    [withObject('part', firmA, a2), 'check 23514'],
    [withObject('part', firmA, null), 'check 23514'],
    [withObject('part', firmB, null), 'check 23514'],
    [sealing(part(1, { byte_ranges: null })), 'check 23514 part_place'],
    [sealing(part(1, { page_count: 2001 })), 'check 23514 part_page_count'],
    [sealing(part(1, { file_name: 'x'.repeat(256) })), 'check 23514 part_file_name'],
    [sealing(part(1, { received_file_hash: plainHash(1) })), 'check 23514 part_received_file_hash'],
    [['doc', JSON.stringify([part(1)])], 'check 23514 received_file_file_kind'],
    [[null, JSON.stringify([part(1)])], 'check 23514'],
  ] as const) {
    assert.equal(await refusal(ask('seal', file, [...given])), said);
    assert.deepEqual(rowsOf('part'), []);
    assert.deepEqual(stageOf(file), ['checking', 0, null, 1]);
  }
});

test('stages: a sealed part is waiting with reason reader_down until the reader exists [LD-F-21]', async () => {
  const { file } = placed({ state: 'checking' });
  await ask('seal', file, sealing(part(1), part(2)));
  assert.deepEqual(
    rowsOf('part').map(({ state, reason }) => [state, reason]),
    [
      ['waiting', 'reader_down'],
      ['waiting', 'reader_down'],
    ],
  );
});

/** A part as a superuser writes it, right in every column. */
function rowOfPart(more: Written = {}): string {
  const { file, key } = shared;
  return insertOf('files.part', {
    firm_id: firmA,
    practice_id: a1,
    receipt_id: key,
    received_file_id: file,
    number: 1,
    origin: 'upload',
    origin_account_id: people.biller.account,
    received_at: '2027-01-15T12:00:00Z',
    received_file_hash: keyedHash(7),
    content_hash: plainHash(1),
    byte_ranges: { method: 'deflate', ranges: [[0, 100]] },
    state: 'waiting',
    ...more,
  });
}
let shared: TestFile;

test('stages: a part row carries its own hash, the keyed hash of its file and its byte ranges, and the constraint refuses a row with neither ranges nor pages or with both [FR-P4-051]', () => {
  shared = placed();
  const pages = { byte_ranges: null, page_range: [1, 2] };
  for (const fits of [{}, pages]) assert.equal(refusedBy(rowOfPart(fits)), null);
  const place = 'part_place';
  const ranges = 'part_byte_ranges';
  for (const [constraint, more] of [
    [place, { byte_ranges: null }],
    [place, { page_range: [1, 2] }],
    ['content_hash', { content_hash: null }],
    ['part_content_hash', { content_hash: keyedHash(1) }],
    ['received_file_hash', { received_file_hash: null }],
    ['part_received_file_hash', { received_file_hash: plainHash(1) }],
    [ranges, { byte_ranges: [[0, 100]] }],
    [ranges, { byte_ranges: 'null' }],
    [ranges, { byte_ranges: { ranges: [[0, 100]] } }],
    [ranges, { byte_ranges: { method: 'stored' } }],
    [ranges, { byte_ranges: { method: 'lzma', ranges: [[0, 100]] } }],
    [ranges, { byte_ranges: { method: null, ranges: [[0, 100]] } }],
    [ranges, { byte_ranges: { method: 'stored', ranges: [] } }],
    [ranges, { byte_ranges: { method: 'stored', ranges: '0-100' } }],
    [ranges, { byte_ranges: { method: 'stored', ranges: [[0, 100]], name: 'x' } }],
    ['part_page_range', { ...pages, page_range: { from: 1 } }],
    ['part_page_range', { ...pages, page_range: [] }],
  ] as const) {
    assert.equal(refusedBy(rowOfPart(more)), constraint, JSON.stringify(more));
  }
});

const documentKinds = [
  ...['payment_file', 'claim_file', 'spreadsheet', 'clinical_note', 'denial_letter'],
  ...['insurer_decision', 'authorization_letter', 'signed_statement', 'patient_consent'],
  ...['insurer_reference_document', 'practice_agreement', 'records_request', 'refund_demand'],
  ...['platform_document', 'coverage_answer', 'insurer_contract', 'fee_schedule'],
  ...['schedule_confirmation', 'payment_statement', 'patient_payment', 'other'],
];

test('stages: each column of a part holds the words and the measure of its rule, and nothing else [FR-P4-013, FR-P4-130, FR-P4-053]', () => {
  shared = placed();
  for (const document_kind of documentKinds) {
    assert.equal(refusedBy(rowOfPart({ document_kind })), null, document_kind);
  }
  for (const restricted_kind of [
    'coverage_answer',
    'insurer_contract',
    'fee_schedule',
    'schedule_confirmation',
  ]) {
    assert.equal(refusedBy(rowOfPart({ restricted_kind })), null, restricted_kind);
  }
  for (const state of [
    ...['held', 'waiting', 'reading', 'ready', 'needs_attention', 'failed', 'removed'],
    ...['quarantined', 'replaced_by_split', 'being_erased'],
  ]) {
    assert.equal(refusedBy(rowOfPart({ state })), null, state);
  }
  const trace = { is_share_of_transfer: true, transfer_trace_number: 'invented 1' };
  const reference = { document_kind: 'insurer_reference_document' };
  for (const fits of [
    { page_count: 2000, file_name: 'x'.repeat(255) },
    trace,
    // Of no practice, for one of the three grounds.
    { practice_id: null, state: 'held' },
    { practice_id: null, ...reference },
    { practice_id: null, practice_count: 2 },
    // Its file has been erased.
    { received_file_id: null },
  ]) {
    assert.equal(refusedBy(rowOfPart(fits)), null, JSON.stringify(fits));
  }
  for (const [constraint, more] of [
    ['part_document_kind', { document_kind: 'cheque' }],
    ['part_restricted_kind', { restricted_kind: 'clinical_note' }],
    ['part_state', { state: 'received' }],
    ['part_reason', { reason: 'made_up' }],
    ['part_origin', { origin: 'post' }],
    ['part_page_count', { page_count: 2001 }],
    ['part_page_count', { page_count: 0 }],
    ['part_file_name', { file_name: 'x'.repeat(256) }],
    ['part_file_name', { file_name: '' }],
    ['part_number', { number: 0 }],
    ['number', { number: null }],
    ['part_practice', { practice_id: null }],
    ['part_transfer_trace_number', { is_share_of_transfer: true }],
    ['part_transfer_trace_number', { transfer_trace_number: 'invented 1' }],
    ['part_practice_count', { practice_count: -1 }],
    ['part_failed_attempts', { failed_attempts: -1 }],
    ['part_version', { version: 0 }],
    ['part_practice_of_firm', { practice_id: b1 }],
    ['part_receipt', { receipt_id: randomUUID() }],
    ['part_received_file', { received_file_id: randomUUID() }],
    ['part_split_from', { split_from_id: randomUUID() }],
    ['part_account', { origin_account_id: people.elsewhere.account }],
    ['part_stored_object', { object: randomUUID() }],
  ] as const) {
    assert.equal(refusedBy(rowOfPart(more)), constraint, JSON.stringify(more));
  }
  assert.equal(refusedBy(`${rowOfPart()}; ${rowOfPart()}`), 'part_number_once');
  const erased = rowOfPart({ received_file_id: null });
  assert.equal(refusedBy(`${erased}; ${erased}`), null);
  const { object } = shared;
  assert.equal(
    refusedBy(`${rowOfPart({ object })}; ${rowOfPart({ object, number: 2 })}`),
    'part_object_once',
  );
  const token = randomUUID();
  assert.equal(
    refusedBy(`${rowOfPart({ token })}; ${rowOfPart({ token, number: 2 })}`),
    'part_token_once',
  );
});

test('stages: the new columns of a file and a refused-file record hold the words of their rules [FR-P4-010, FR-P4-035]', () => {
  const { file } = placed();
  const set = (column: string, value: string | number | null): string =>
    `UPDATE files.received_file SET ${column} = ${quoted(value)} WHERE id = '${file}'`;
  const kinds = ['pdf', 'png', 'jpeg', 'tiff', 'csv', 'xlsx', 'zip', 'x12'];
  const reasons = [
    ...['not_a_kind', 'kind_not_yet_accepted', 'over_limit', 'failed_scan', 'scan_partial'],
    ...['scanner_down', 'signatures_old', 'over_plan_limit', 'reader_down', 'worker_failed'],
    ...['card_data', 'failed_later_scan', 'confidence_low'],
  ];
  const record = (more: Written = {}): string =>
    insertOf('files.refused_file_record', {
      firm_id: firmA,
      content_hash: keyedHash(1),
      size: 1,
      reason: 'not_a_kind',
      ...more,
    });
  for (const kind of kinds) assert.equal(refusedBy(set('file_kind', kind)), null, kind);
  for (const reason of reasons) {
    assert.equal(refusedBy(set('reason', reason)), null, reason);
    assert.equal(refusedBy(record({ reason })), null, reason);
  }
  assert.equal(refusedBy(set('file_kind', 'doc')), 'received_file_file_kind');
  assert.equal(refusedBy(set('reason', 'made_up')), 'received_file_reason');
  assert.equal(refusedBy(set('failed_attempts', -1)), 'received_file_failed_attempts');
  assert.equal(refusedBy(set('failed_attempts', null)), 'failed_attempts');
  for (const [constraint, more] of [
    ['refused_file_record_content_hash', { content_hash: plainHash(1) }],
    ['refused_file_record_size', { size: 0 }],
    ['refused_file_record_size', { size: 209_715_201 }],
    ['refused_file_record_reason', { reason: 'made_up' }],
    ['reason', { reason: null }],
    ['refused_file_record_account', { account_id: people.elsewhere.account }],
  ] as const) {
    assert.equal(refusedBy(record(more)), constraint, JSON.stringify(more));
  }
});

test('stages: no login role writes files.part or files.refused_file_record; the functions alone do [SR-P4-029]', () => {
  const held = (table: string): string =>
    server.sql(
      name,
      `SELECT coalesce(string_agg(r.rolname || ' ' || p.kind, ',' ORDER BY r.rolname, p.kind), 'nobody')
         FROM pg_roles r
        CROSS JOIN unnest('{SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER}'::text[]) AS p (kind)
        WHERE r.rolcanlogin AND NOT r.rolsuper
          AND (has_table_privilege(r.oid, '${table}', p.kind)
               OR CASE WHEN p.kind IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                       THEN has_any_column_privilege(r.oid, '${table}', p.kind) ELSE false END)`,
    );
  assert.equal(held('files.part'), 'nobody');
  assert.equal(held('files.refused_file_record'), 'nobody');
  assert.equal(held('files.received_file'), 'nobody');
  // The words of the rights, tried: a superuser takes on the role.
  for (const role of ['rcm_application', jobLogin]) {
    for (const table of ['files.part', 'files.refused_file_record']) {
      for (const statement of [
        `INSERT INTO ${table} (firm_id) VALUES ('${firmA}')`,
        `UPDATE ${table} SET firm_id = firm_id`,
        `DELETE FROM ${table}`,
      ]) {
        assert.throws(
          () => server.sql(name, `SET ROLE ${role}; ${statement}`),
          /permission denied for table/,
          `${role}: ${statement}`,
        );
      }
    }
  }
  // The refused-file record is a fact: its owner adds one and never changes it.
  assert.throws(
    () =>
      server.sql(name, `SET ROLE rcm_owner_files; UPDATE files.refused_file_record SET size = 1`),
    /permission denied for table refused_file_record/,
  );
});

test('stages: the owner of the functions reads whose an object is, and nothing by which it is found in the store [SR-P4-029, NFR-ISO]', () => {
  const { object } = placed();
  const read = (columns: string): string =>
    server.sql(name, `SET ROLE rcm_owner_files; SELECT ${columns} FROM files.stored_object`);
  assert.equal(
    read(
      `id = '${object}', firm_id = '${firmA}', practice_id IS NULL, owner_type, owner_id IS NULL`,
    ),
    't|t|t|received_file|f',
  );
  for (const column of [
    ...['location', 'wrapped_by', 'size', 'stored_at', 'last_checked_at', '*'],
  ]) {
    assert.throws(() => read(column), /permission denied for table stored_object/, column);
  }
  for (const change of [
    'UPDATE files.stored_object SET owner_id = owner_id',
    'DELETE FROM files.stored_object',
  ]) {
    assert.throws(
      () => server.sql(name, `SET ROLE rcm_owner_files; ${change}`),
      /permission denied for table stored_object/,
    );
  }
});

test('stages: check_object gives what opens the object of a file under a check, and the keyed hash of its live key [SR-P4-029, NFR-ISO, LD-F-57]', async () => {
  const { file, object } = placed({ state: 'checking', bytes: 41 });
  const row = rowsOf('stored_object').find(({ id }) => id === object);
  assert.deepEqual(await ask('object', file), {
    object_token: row?.object_token,
    key_reference: row?.key_reference,
    content_hash: Buffer.from(plainHash(1).slice(2), 'hex'),
    state: 'stored',
    keyed_hash: Buffer.from(keyedHash(41).slice(2), 'hex'),
  });
  for (const state of ['received', 'waiting', 'failed', 'sealed']) {
    const other = placed({ state });
    assert.equal(await refusal(ask('object', other.file)), 'check 23514', state);
  }
});

test('stages: object_record writes the row of the object of a part, of the firm and the practice of its file [LD-F-57]', async () => {
  const by = { who: 'neighbour', practice: a2 } as const;
  const { file } = placed({ state: 'checking', ...by });
  const [id, token, reference] = [randomUUID(), randomUUID(), randomUUID()];
  const hash = Buffer.alloc(32, 9);
  const { object } = await ask('record', file, [id, token, 131, hash, reference], by);
  const row = rowsOf('stored_object').find((one) => one.id === object);
  assert.deepEqual(
    [row?.firm_id, row?.practice_id, row?.owner_type, row?.owner_id, row?.object_token],
    [firmA, a2, 'part', id, token],
  );
  assert.deepEqual(
    [row?.size, row?.content_hash, row?.key_reference, row?.state],
    [131, `\\x${hash.toString('hex')}`, reference, 'stored'],
  );
  const other = placed();
  const more = [randomUUID(), randomUUID(), 131, hash, randomUUID()];
  assert.equal(await refusal(ask('record', other.file, more)), 'check 23514');
});

test('stages: every function raises on a state that Table 6 does not allow, and the data package maps it to conflict [ST-P4-024]', async () => {
  for (const [state, attempts] of [
    ['received', 0],
    ['waiting', 0],
    ['failed', 1],
    ['failed', 3],
    ['sealed', 0],
    ['held_unread', 0],
    ['to_be_sorted', 0],
    ['quarantined', 0],
    ['being_erased', 0],
  ] as const) {
    const { file, key } = placed({ state, attempts });
    for (const of of ends) {
      // The kind `check` is one that the dispatcher answers with `conflict`.
      assert.equal(await refusal(ask(of, file, right[of]())), 'check 23514', `${of} ${state}`);
      assert.deepEqual(stageOf(file), [state, attempts, null, 1]);
    }
    assert.ok(rowsOf('received_file_live_key').some(({ id }) => id === key));
  }
  assert.deepEqual(rowsOf('part'), []);
  assert.deepEqual(rowsOf('refused_file_record'), []);
});

test('stages: a file of another firm, and one that is not there, is refused by every function [SR-P4-029, NFR-ISO]', async () => {
  const { file } = placed({ state: 'checking' });
  const ofB = { who: 'elsewhere', practice: b1 } as const;
  const record = (): unknown[] => [randomUUID(), randomUUID(), 1, Buffer.alloc(32), randomUUID()];
  const others = { begin: () => [], object: () => [], record };
  for (const of of ['begin', 'object', 'record', ...ends] as const) {
    const given = { ...others, ...right }[of]();
    assert.equal(await refusal(ask(of, file, given, ofB)), 'denied 42501', of);
    assert.equal(await refusal(ask(of, randomUUID(), given)), 'denied 42501', of);
  }
  assert.deepEqual(stageOf(file), ['checking', 0, null, 1]);
  assert.equal(rowsOf('stored_object').filter((row) => row.firm_id !== firmA).length, 0);
  // The wall of the function, and not the policy behind it, is what says so.
  const asB = (call: string): string =>
    server.sql(
      name,
      `BEGIN;
       DO $$ BEGIN PERFORM platform.scope_write('${firmB}', '${people.elsewhere.account}', 'job', 'person', true, '{}', '{}', '{}', NULL, 'file.check'); END $$;
       SET LOCAL ROLE ${jobLogin}; SELECT ${call}; ROLLBACK;`,
    );
  for (const call of [
    `files.check_object('${file}')`,
    `files.object_record('${file}', gen_random_uuid(), gen_random_uuid(), 1, sha256('a'), gen_random_uuid())`,
  ]) {
    assert.throws(() => asB(call), /the file is not one of the firm/);
  }
});

test('stages: a file of a practice that the job of the step lacks is refused by every function [SR-P4-029, NFR-ISO, LD-F-61]', async () => {
  const { file } = placed({ state: 'checking', practice: a2 });
  const record = [randomUUID(), randomUUID(), 1, Buffer.alloc(32), randomUUID()];
  const others = { begin: () => [], object: () => [], record: () => record };
  for (const of of ['begin', 'object', 'record', ...ends] as const) {
    const given = { ...others, ...right }[of]();
    assert.equal(await refusal(ask(of, file, given, { practice: a1 })), 'denied 42501', of);
  }
  assert.deepEqual(stageOf(file), ['checking', 0, null, 1]);
  // That one is said to be of the practice, and not of the firm; and with it they answer.
  const under = (all: boolean, practices: string): string =>
    server.sql(
      name,
      `BEGIN;
       DO $$ BEGIN PERFORM platform.scope_write('${firmA}', '${people.biller.account}', 'job', 'person', ${String(all)}, '{${practices}}', '{}', '{}', NULL, 'file.check'); END $$;
       SET LOCAL ROLE ${jobLogin}; SELECT state FROM files.check_object('${file}'); ROLLBACK;`,
    );
  assert.throws(() => under(false, a1), /the file is not one of the practices of the scope/);
  assert.match(under(false, `${a1},${a2}`), /stored/);
  assert.match(under(true, ''), /stored/);
});

test('stages: the functions serve the scope of a step, and no other [SR-P4-029, LD-202]', () => {
  const { file } = placed();
  const checking = placed({ state: 'checking' });
  const parts = JSON.stringify([part(1)]);
  const asks = {
    begin: `files.check_begin('${file}')`,
    object: `files.check_object('${checking.file}')`,
    record: `files.object_record('${checking.file}', gen_random_uuid(), gen_random_uuid(), 1, sha256('a'), gen_random_uuid())`,
    wait: `files.check_wait('${checking.file}', 'scanner_down')`,
    fail: `files.check_fail('${checking.file}', 'worker_failed')`,
    refuse: `files.check_refuse('${checking.file}', 'failed_scan')`,
    seal: `files.check_seal('${checking.file}', 'pdf', '${parts}')`,
  };
  // The scope of the biller in every way, but of this kind. A superuser writes it.
  const under = (kind: string | null, ask: string): string =>
    server.sql(
      name,
      `BEGIN;
       ${
         kind === null
           ? ''
           : `DO $$ BEGIN PERFORM platform.scope_write('${firmA}', '${people.biller.account}', '${kind}', 'person', true, '{}', '{}', '{}', ${['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL'}, 'file.check'); END $$;`
       }
       SET LOCAL ROLE ${jobLogin};
       SELECT ${ask};
       ROLLBACK;`,
    );
  for (const [of, ask] of Object.entries(asks)) {
    assert.doesNotThrow(() => under('job', ask), of);
    for (const kind of [null, 'staff', 'portal', 'operator', 'platform', 'link']) {
      assert.throws(
        () => under(kind, ask),
        /a file is checked under the scope of a step/,
        `${of} ${String(kind)}`,
      );
    }
  }
  // Only the login that the kind of the step is registered to calls them.
  assert.equal(
    server.sql(
      name,
      `SELECT string_agg(DISTINCT r.rolname, ',') FROM pg_proc p, pg_roles r
        WHERE p.pronamespace = 'files'::regnamespace AND p.proname SIMILAR TO '(check|object)\\_%'
          AND NOT r.rolsuper AND has_function_privilege(r.oid, p.oid, 'EXECUTE')`,
    ),
    `${jobLogin},rcm_owner_files`,
  );
});

test('stages: a file whose upload is not known is not begun [FR-P4-010]', async () => {
  const { file, upload } = placed();
  server.sql(name, `DELETE FROM files.upload WHERE id = '${upload}'`);
  assert.match(await refusal(ask('begin', file)), /^check 23514/);
  assert.deepEqual(stageOf(file), ['received', 0, null, 1]);
});

/** What a statement of a superuser meets that waits for a lock no longer than a moment. */
const waits = (statement: string): boolean => {
  try {
    server.sql(name, `SET lock_timeout = '100ms'; ${statement}`);
    return false;
  } catch (error) {
    assert.match(String(error), /lock timeout/);
    return true;
  }
};

test('stages: a check that began twice is stored by the lease that is left alone [LD-F-59]', async () => {
  const { file } = placed();
  const [first, second] = [takenStep(server, name, file), takenStep(server, name, file)];
  const begin = async ({ step, token }: typeof first, end: 'finish' | 'fail') => {
    const answer = await jobs.inStep(step, token, async (tx) => ({
      value: await tx.query<Row>(calls.begin, [file]),
      end,
    }));
    return 'value' in answer ? answer.value[0]?.outcome : answer.answer;
  };
  assert.equal(await begin(first, 'finish'), 'begun');
  assert.equal(await begin(second, 'finish'), 'begun');
  assert.deepEqual(stageOf(file), ['checking', 0, null, 3]);
  assert.equal(await begin(first, 'finish'), 'gone');
  assert.deepEqual(stageOf(file), ['checking', 0, null, 3]);
});

test('locks: check_begin holds the live key and then the file, and another on the key waits [ADR-055, ST-P4-024]', async () => {
  const { file, key } = placed();
  const onKey = `UPDATE files.received_file_live_key SET is_live = is_live WHERE id = '${key}'`;
  const onFile = `UPDATE files.received_file SET state = state WHERE id = '${file}'`;
  const first = takenStep(server, name, file);
  await jobs.inStep(first.step, first.token, async (tx) => {
    await tx.query(calls.begin, [file]);
    assert.ok(waits(onKey));
    assert.ok(waits(onFile));
    return { value: null, end: 'finish' };
  });
  assert.equal(waits(onKey), false);

  // One that waits for the key has not taken the file yet.
  server.sql(name, `UPDATE files.received_file SET state = 'received' WHERE id = '${file}'`);
  server.sql(
    name,
    `CREATE FUNCTION files.hold_key(key uuid) RETURNS void LANGUAGE sql SECURITY DEFINER
       AS 'SELECT 1 FROM files.received_file_live_key WHERE id = key FOR UPDATE';
     GRANT EXECUTE ON FUNCTION files.hold_key TO ${jobLogin};`,
  );
  const [holder, waiter] = [takenStep(server, name, file), takenStep(server, name, file)];
  let second: Promise<unknown> | undefined;
  await jobs.inStep(holder.step, holder.token, async (tx) => {
    await tx.query('SELECT files.hold_key($1)', [key]);
    second = jobs.inStep(waiter.step, waiter.token, async (inner) => ({
      value: await inner.query<Row>(calls.begin, [file]),
      end: 'finish',
    }));
    const waitsForALock = (): string =>
      server.sql(name, `SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock'`);
    for (let tries = 0; tries < 200 && waitsForALock() === '0'; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(waitsForALock(), '1');
    assert.equal(waits(onFile), false);
    return { value: null, end: 'finish' };
  });
  const answer = (await second) as { value: Row[] };
  assert.equal(answer.value[0]?.outcome, 'begun');
});

test('stages: the four events of a check are written in the step, of the file and with their details [FR-P4-010]', async () => {
  const run = async (file: string, action: string, of: Name, given: unknown[], detail: Detail) => {
    const { step, token } = takenStep(server, name, file);
    const act: Act = { action, subject: { record: { type: 'received_file', id: file } } };
    const answer = await jobs.actStep(step, token, act, async (tx) => {
      await tx.query(calls[of], [file, ...given]);
      await tx.audit({ practice: a1, record: { type: 'received_file', id: file }, detail });
      return { value: null, end: 'finish' };
    });
    assert.ok('value' in answer, answer.answer);
  };
  const file = (): string => placed({ state: 'checking' }).file;
  const [sealed, refused, failed, waiting] = [file(), file(), file(), file()];
  await run(sealed, 'file.checked', 'seal', sealing(part(1)), { kind: 'pdf', parts: 1 });
  await run(refused, 'file.refused', 'refuse', right.refuse(), {
    reason: 'failed_scan',
    size: 100,
  });
  await run(failed, 'file.check_failed', 'fail', right.fail(), {
    reason: 'worker_failed',
    attempt: 1,
  });
  await run(waiting, 'file.check_waiting', 'wait', right.wait(), { reason: 'scanner_down' });
  const events = JSON.parse(
    server.sql(
      name,
      `SELECT json_agg(json_build_array(e.action, a.class, e.outcome, e.practice_id, e.record_type,
                                        r.subject_id, e.detail) ORDER BY e.id)
         FROM audit.event e JOIN audit.action a ON a.code = e.action
         JOIN audit.identity_record r ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier`,
    ),
  ) as unknown;
  const of = [a1, 'received_file'];
  assert.deepEqual(events, [
    ['file.checked', 'change', 'done', ...of, sealed, { kind: 'pdf', parts: 1 }],
    ['file.refused', 'change', 'done', ...of, refused, { reason: 'failed_scan', size: 100 }],
    ['file.check_failed', 'other', 'done', ...of, failed, { reason: 'worker_failed', attempt: 1 }],
    ['file.check_waiting', 'other', 'done', ...of, waiting, { reason: 'scanner_down' }],
  ]);
  assert.equal(
    server.sql(name, `SELECT of_practice FROM audit.record_type WHERE code = 'part'`),
    't',
  );
});

test('stages: file.check on the generic path answers conflict and logs file.check.wrong_runner [LD-F-19]', async () => {
  const { dispatchStep } = dispatcher({ registry, database: jobs, logger });
  const refusedLine = (more: Row): Row => ({
    level: 'warn',
    code: 'operation.refused',
    op: 'file.check',
    ...more,
  });
  const told = (): Row[] =>
    lines.map((line) => {
      const { level, code, op, answer, reason } = JSON.parse(line) as Row;
      return Object.fromEntries(
        Object.entries({ level, code, op, answer, reason }).filter(
          ([, value]) => value !== undefined,
        ),
      );
    });
  const run = async (): Promise<void> => {
    const { file } = placed();
    lines.length = 0;
    const answer = await dispatchStep(takenStep(server, name, file));
    assert.deepEqual(answer, { outcome: 'failed', because: 'refused' });
    assert.deepEqual(stageOf(file), ['received', 0, null, 1]);
  };
  // One who holds the permission for named practices alone is refused before the operation runs.
  await run();
  assert.deepEqual(told(), [refusedLine({ answer: 'not_found', reason: 'scope' })]);
  const mark = (scope: string): string =>
    server.sql(name, `UPDATE identity.role_permission SET scope_mark = '${scope}'`);
  mark('firm');
  try {
    await run();
  } finally {
    mark('assigned');
  }
  assert.deepEqual(told(), [
    { level: 'warn', code: 'file.check.wrong_runner', op: 'file.check' },
    refusedLine({ answer: 'conflict' }),
  ]);
  assert.equal(
    server.sql(name, `SELECT string_agg(action || ' ' || outcome, ',') FROM audit.event`),
    'file.checked refused,file.checked refused',
  );
});

test('stages: the step kind of the check comes with a release, of the class and the login it needs [LD-F-19]', () => {
  assert.equal(
    server.sql(
      name,
      `SELECT concat_ws(' ', code, of, class, runtime, role, max_crashes, max_failures, purpose_from,
                        owner_table, owner_key) FROM queue.step_kind`,
    ),
    'file.check firm reading node job_normal 3 3 job files.received_file id',
  );
});
