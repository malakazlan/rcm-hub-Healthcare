import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { stepKindList, stepKindRows, stepKinds } from '@rcm/catalogue';
import { DatabaseError, openDatabase, type StepDatabase } from '@rcm/data';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import {
  drawnBy,
  jobLogin,
  keyedHash,
  newPart,
  objectSql,
  plainHash,
  takenStep,
  type TestPart,
  type WantedPart,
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
let name: string;
let jobs: StepDatabase;

before(async () => {
  name = await productDatabase(server);
  server.sql(name, uploadsSql);
  const known = tables.map((table) => table.name);
  await bringRows(server, name, {
    ...{ operations: [], actions: [] },
    stepKinds: stepKindRows(stepKindList(stepKinds, known)),
  });
  const pooler = await productPooler(server);
  jobs = openDatabase({
    connectionString: pooler.url(name, jobLogin),
    ...{ tables, connections: 3 },
  });
});
beforeEach(() => {
  server.sql(
    name,
    `DELETE FROM files.text_flag; DELETE FROM files.confirmed_word; DELETE FROM files.text_version_page;
     DELETE FROM files.text_version_state; DELETE FROM files.text_version; DELETE FROM files.text_page;
     DELETE FROM files.page_mask; DELETE FROM files.page; DELETE FROM files.part;
     DELETE FROM files.received_file; DELETE FROM files.received_file_live_key;
     DELETE FROM files.upload; DELETE FROM files.stored_object;
     DELETE FROM queue.step; DELETE FROM identity.job_practice; DELETE FROM identity.job;`,
  );
});
after(async () => {
  await jobs.end();
  server.stop();
});

type Row = Record<string, unknown>;
const rowsOf = (table: string, order = 'id'): Row[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(t ORDER BY t.${order}), '[]') FROM files.${table} t`,
    ),
  ) as Row[];
const rowOf = (table: string, id: string): Row =>
  rowsOf(table).find((row) => row.id === id) ?? assert.fail(`no row of ${table}`);
const pagesOf = (): Row[] => rowsOf('page', 'file_page_number');
/** What a stage is made of: the state, how often the reading failed, why it is so. */
const stageOf = (part: string): unknown[] => {
  const { state, failed_attempts, reason, version } = rowOf('part', part);
  return [state, failed_attempts, reason, version];
};

const calls = {
  begin: 'SELECT * FROM files.read_begin($1)',
  object: 'SELECT * FROM files.read_object($1)',
  record: 'SELECT files.text_object_record($1, $2, $3, $4, $5, $6) AS object',
  fail: 'SELECT * FROM files.read_fail($1, $2)',
  store: 'SELECT * FROM files.read_store($1, $2)',
};
type Name = keyof typeof calls;
interface By {
  who?: Person;
  practice?: string;
}

/** One function in a step of its own, whose transaction commits: the one row that it answers. */
async function ask(of: Name, part: string, more: unknown[] = [], by: By = {}): Promise<Row> {
  const { step, token } = takenStep(server, name, part, { ...by, kind: 'file.read' });
  const answer = await jobs.inStep(step, token, async (tx) => ({
    value: await tx.query<Row>(calls[of], [part, ...more]),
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
const placed = (wanted: WantedPart = {}): TestPart => newPart(server, name, wanted);

const reader = 'rd1-tess5.5.4-eng0123abcd-osd89abcdef';
const drawnAfter = 'pd2-pdfium7001-pil13.0.0';
const word = { left: 10, top: 20, width: 300, height: 40 };

/** The object of the words of a page, as a caller recorded it before. */
function wordsOf(page: string, more: { type?: string; practice?: string; owner?: string } = {}) {
  const object = randomUUID();
  const { type = 'text_page', practice = a1, owner = page } = more;
  server.sql(name, objectSql(object, type, owner, firmA, practice));
  return object;
}
let hashes = 100;
/** The page as it was when its reading began. */
const versionOf = (id: string): unknown => rowOf('page', id).version;
const readPage = (id: string, more: Row = {}, text: Row = {}): Row => ({
  ...{
    id,
    version: versionOf(id),
    turn: 0,
    drawing_version: drawnBy,
    outcome: 'read',
    text_source: 'scan',
    flags: [],
    proposals: [],
  },
  text_page: {
    ...{ id: randomUUID(), object: wordsOf(id), content_hash: keyedHash((hashes += 1)) },
    ...{ raw_picture_hash: plainHash(hashes), not_read_areas: null, confidence: 0.874 },
    ...text,
  },
  ...more,
});
const without = (id: string, outcome: string, proposals: Row[] = [], more: Row = {}): Row => ({
  ...{ id, version: versionOf(id), turn: 0, drawing_version: drawnBy, outcome },
  ...{ text_page: null, text_source: null, flags: [], proposals },
  ...more,
});
const reading = (pages: Row[], more: Row = {}): unknown[] => [
  JSON.stringify({ reader_version: reader, content_hash: keyedHash(9), pages, ...more }),
];
const wholeReading = ({ pages }: TestPart): unknown[] => reading(pages.map((id) => readPage(id)));

/** A mask as its owner writes it: in force by the hand of a person, unless told otherwise. */
function mask(page: string, area: object | null, more: Row = {}): string {
  const id = randomUUID();
  const row: Row = {
    ...{ id, firm_id: firmA, practice_id: a1, page_id: page, whole_page: area === null, area },
    ...{ reason: 'cheque', proposed_by_code: false, marked_by: people.biller.account },
    ...{ state: 'in_force', ...more },
  };
  const values = Object.values(row).map((value) =>
    value === null ? 'NULL' : `'${typeof value === 'string' ? value : JSON.stringify(value)}'`,
  );
  server.sql(
    name,
    `INSERT INTO files.page_mask (${Object.keys(row).join()}) VALUES (${values.join()});
     UPDATE files.page SET mask_state = '${String(row.state)}'
      WHERE id = '${page}' AND '${String(row.state)}' IN ('proposed', 'in_force')`,
  );
  return id;
}

test('reading: a part passes waiting, reading, ready; a crash leaves it failed with worker_failed and retriable [FR-P4-010]', async () => {
  const made = placed({ reason: 'reader_down' });
  assert.deepEqual(stageOf(made.part), ['waiting', 0, 'reader_down', 1]);
  assert.equal((await ask('begin', made.part)).outcome, 'begun');
  assert.deepEqual(stageOf(made.part), ['reading', 0, null, 2]);
  assert.deepEqual(await ask('fail', made.part, ['worker_failed']), {
    ...{ outcome: 'failed', attempts: 1 },
  });
  assert.deepEqual(stageOf(made.part), ['failed', 1, 'worker_failed', 3]);
  assert.equal((await ask('begin', made.part)).outcome, 'begun');
  assert.deepEqual(stageOf(made.part), ['reading', 1, null, 4]);
  const stored = await ask('store', made.part, wholeReading(made));
  const [version] = rowsOf('text_version');
  assert.deepEqual(stored, { outcome: 'ready', text_version: version?.id });
  assert.deepEqual(stageOf(made.part), ['ready', 0, null, 5]);
  // The words of a reason are those of the function.
  const other = placed({ state: 'reading' });
  for (const reason of ['reader_down', 'card_data', 'made_up', null]) {
    assert.equal(await refusal(ask('fail', other.part, [reason])), 'check 23514', String(reason));
  }
  assert.deepEqual(stageOf(other.part), ['reading', 0, null, 1]);
});

test('reading: read_begin begins what waits, is read already or failed fewer than 3 times, and nothing else [FR-P4-010, ST-P4-010, LD-F-68]', async () => {
  const limit = 'over_plan_limit';
  for (const [wanted, outcome] of [
    [{ state: 'waiting', reason: 'reader_down' }, 'begun'],
    [{ state: 'failed', reason: 'worker_failed' }, 'begun'],
    [{ state: 'failed', attempts: 1, reason: 'worker_failed' }, 'begun'],
    [{ state: 'failed', attempts: 2, reason: 'worker_failed' }, 'begun'],
    [{ state: 'failed', attempts: 3, reason: 'worker_failed' }, 'needs_person'],
    // Its step was lost on the way, and there is no other that reads it.
    [{ state: 'reading', attempts: 2 }, 'begun'],
    [{ state: 'waiting', reason: limit }, 'not_now'],
    [{ state: 'failed', attempts: 1, reason: limit }, 'not_now'],
    [{ state: 'ready' }, 'not_now'],
    [{ state: 'needs_attention' }, 'not_now'],
    [{ state: 'held', reason: 'card_data' }, 'not_now'],
    [{ state: 'removed' }, 'not_now'],
    [{ state: 'quarantined' }, 'not_now'],
    [{ state: 'replaced_by_split' }, 'not_now'],
    [{ state: 'being_erased' }, 'not_now'],
    // A table has no page to read.
    [{ state: 'waiting', reason: 'reader_down', pages: 0, kind: 'csv' }, 'not_now'],
  ] as const) {
    const made = placed(wanted);
    const was = stageOf(made.part);
    const answer = await ask('begin', made.part);
    const isBegun = outcome === 'begun';
    assert.equal(answer.outcome, outcome, JSON.stringify(wanted));
    assert.deepEqual(
      [answer.file_kind, answer.practice, (answer.pages as Row[] | null)?.length],
      isBegun ? ['pdf', a1, 3] : [null, null, undefined],
    );
    assert.deepEqual(stageOf(made.part), isBegun ? ['reading', was[1], null, 2] : was);
  }
  // One whose file is on its way out is not read either.
  const gone = placed();
  server.sql(name, `UPDATE files.part SET file_state_ok = false WHERE id = '${gone.part}'`);
  assert.equal((await ask('begin', gone.part)).outcome, 'not_now');
  assert.deepEqual(stageOf(gone.part), ['waiting', 0, null, 1]);
});

test('reading: read_begin takes the kind of a document that is its whole file from the file, and leaves one whose kind nobody knows [LD-F-72, FR-P4-010]', async () => {
  for (const [ofFile, answer] of [
    ['pdf', { outcome: 'begun', reason: null, file_kind: 'pdf' }],
    // An entry of an archive is of another kind than the archive, and nothing tells which.
    ['zip', { outcome: 'not_now', reason: 'kind_unknown', file_kind: null }],
    [null, { outcome: 'not_now', reason: 'kind_unknown', file_kind: null }],
  ] as const) {
    const made = placed({ kind: null, attempts: 1, state: 'failed', reason: 'worker_failed' });
    const kind = ofFile === null ? 'NULL' : `'${ofFile}'`;
    server.sql(
      name,
      `UPDATE files.received_file SET file_kind = ${kind} WHERE id = '${made.file}'`,
    );
    const { outcome, reason, file_kind } = await ask('begin', made.part);
    assert.deepEqual({ outcome, reason, file_kind }, answer);
    assert.deepEqual(
      stageOf(made.part),
      ofFile === 'pdf' ? ['reading', 1, null, 2] : ['failed', 1, 'worker_failed', 1],
    );
  }
  // What is handled otherwise is so whatever its kind, and the kind of the part itself counts first.
  const done = await ask('begin', placed({ kind: null, state: 'ready' }).part);
  assert.deepEqual([done.outcome, done.reason], ['not_now', null]);
  const entry = placed({ kind: 'png' });
  server.sql(name, `UPDATE files.received_file SET file_kind = 'zip' WHERE id = '${entry.file}'`);
  assert.equal((await ask('begin', entry.part)).file_kind, 'png');
});

test('reading: read_begin tells the pages in their order, each with its size, its turn and the masks in force [FR-P4-144]', async () => {
  const made = placed({ kind: 'tiff', practice: a2, who: 'neighbour' });
  const [one = '', two = '', three = ''] = made.pages;
  const other = { left: 0, top: 0, width: 5, height: 6 };
  const inFirm = { practice_id: a2 };
  mask(one, null, inFirm);
  mask(two, word, inFirm);
  mask(two, other, inFirm);
  mask(two, { ...other, left: 9 }, { ...inFirm, state: 'removed' });
  mask(three, other, { ...inFirm, state: 'proposed', proposed_by_code: true, marked_by: null });
  server.sql(
    name,
    `UPDATE files.page SET mask_state = 'in_force' WHERE id = '${two}';
     UPDATE files.page SET turn_corrected = 90, tilt_corrected = 1.5, file_page_number = 9 WHERE id = '${one}'`,
  );
  const by = { who: 'neighbour', practice: a2 } as const;
  const { pages, ...answer } = await ask('begin', made.part, [], by);
  assert.deepEqual(answer, { outcome: 'begun', reason: null, file_kind: 'tiff', practice: a2 });
  const size = { width: 1700, height: 2200, version: 1, has_text: false };
  const told = pages as (Row & { masks: { left?: number }[] })[];
  told[0]?.masks.sort((a, b) => Number(b.left) - Number(a.left));
  assert.deepEqual(told, [
    { ...size, id: two, number: 2, turn: 0, tilt: 0, mask_state: 'in_force', masks: [word, other] },
    { ...size, id: three, number: 3, turn: 0, tilt: 0, mask_state: 'proposed', masks: [] },
    { ...size, id: one, number: 9, turn: 90, tilt: 1.5, mask_state: 'in_force', masks: ['whole'] },
  ]);
});

test('reading: read_object gives the object of the document that is read, and text_object_record the row of one of a page [SR-P4-029]', async () => {
  const made = placed({ state: 'reading' });
  const row = rowOf('stored_object', made.ofPart);
  assert.deepEqual(await ask('object', made.part), {
    object_token: row.object_token,
    key_reference: row.key_reference,
    content_hash: Buffer.from(plainHash(1).slice(2), 'hex'),
    state: 'stored',
  });
  const [page = ''] = made.pages;
  const [token, reference] = [randomUUID(), randomUUID()];
  const more = [token, 77, Buffer.alloc(32, 9), reference];
  const { object } = await ask('record', made.part, [page, ...more]);
  const recorded = rowOf('stored_object', String(object));
  assert.deepEqual(
    [recorded.firm_id, recorded.practice_id, recorded.owner_type, recorded.owner_id],
    [firmA, a1, 'text_page', page],
  );
  assert.deepEqual(
    [recorded.object_token, recorded.size, recorded.key_reference, recorded.state],
    [token, 77, reference, 'stored'],
  );
  assert.equal(recorded.content_hash, `\\x${'09'.repeat(32)}`);
  // A page of another document has its words under that one.
  const [strange = ''] = placed({ state: 'reading' }).pages;
  assert.equal(await refusal(ask('record', made.part, [strange, ...more])), 'check 23514');
  assert.equal(await refusal(ask('record', made.part, [null, ...more])), 'check 23514');
});

test('reading: read_store of three pages makes one version in force with three text pages, and a second one takes its place [FR-P4-012, FR-P4-014, FR-P4-075, FR-P4-077]', async () => {
  const made = placed({ state: 'reading', attempts: 2 });
  const [one = '', two = '', three = ''] = made.pages;
  server.sql(
    name,
    `UPDATE files.page SET restricted_kind = 'fee_schedule', is_protected = true WHERE id = '${two}'`,
  );
  const first = [
    readPage(one),
    readPage(two, { drawing_version: drawnAfter }, { confidence: 0.6, not_read_areas: [word] }),
    readPage(three, {}, { confidence: null }),
  ];
  // In whatever order they are told.
  const stored = await ask('store', made.part, reading([...first].reverse()));
  assert.deepEqual(stageOf(made.part), ['ready', 0, null, 2]);
  const [version, ...others] = rowsOf('text_version');
  assert.ok(version);
  assert.deepEqual(others, []);
  const { id, made_at, ...said } = version;
  assert.deepEqual(stored, { outcome: 'ready', text_version: id });
  assert.ok(Math.abs(Date.parse(String(made_at)) - Date.now()) < 300_000);
  assert.deepEqual(said, {
    ...{ firm_id: firmA, practice_id: a1, part_id: made.part, version_number: 1 },
    ...{ content_hash: keyedHash(9), made_by: 'reading', reader_version: reader },
    ...{ corrected_by: null, previous_id: null },
  });
  const texts = first.map(({ text_page }) => text_page as Row);
  assert.deepEqual(
    pagesOf().map((page) => [
      ...[page.text_source, page.reading_confidence, page.drawing_version, page.version],
      ...[page.page_kind, page.turn_corrected, page.mask_state, page.is_read_once],
    ]),
    [
      ['scan', 0.874, drawnBy, 2, null, 0, 'none', false],
      ['scan', 0.6, drawnAfter, 2, null, 0, 'none', false],
      ['scan', null, drawnBy, 2, null, 0, 'none', false],
    ],
  );
  const byPage = (a: Row, b: Row): number => (String(a.page_id) < String(b.page_id) ? -1 : 1);
  const expected = first.map((page, at) => ({
    ...{ id: texts[at]?.id, firm_id: firmA, practice_id: a1, page_id: page.id },
    ...{ content_hash: texts[at]?.content_hash, object: texts[at]?.object },
    not_read_areas: at === 1 ? [word] : null,
    // Both as the page has them.
    ...{ restricted_kind: at === 1 ? 'fee_schedule' : null, is_protected: at === 1 },
  }));
  assert.deepEqual(rowsOf('text_page').sort(byPage), expected.sort(byPage));
  assert.deepEqual(
    rowsOf('text_version_page', 'page_id').sort(byPage),
    first
      .map((page, at) => ({
        ...{ text_version_id: id, page_id: page.id, text_page_id: texts[at]?.id },
        ...{ raw_picture_hash: texts[at]?.raw_picture_hash, firm_id: firmA, practice_id: a1 },
      }))
      .sort(byPage),
  );
  const states = (): unknown[] =>
    rowsOf('text_version_state', 'changed_at').map((row) => [row.text_version_id, row.state]);
  assert.deepEqual(states(), [[id, 'current']]);

  server.sql(name, `UPDATE files.part SET state = 'reading' WHERE id = '${made.part}'`);
  const { pages } = await ask('begin', made.part);
  assert.deepEqual(
    (pages as Row[]).map((page) => page.has_text),
    [true, true, true],
  );
  const again = await ask('store', made.part, wholeReading(made));
  const second = rowOf('text_version', String(again.text_version));
  assert.deepEqual([second.version_number, second.previous_id], [2, id]);
  assert.deepEqual(states(), [
    [id, 'superseded'],
    [second.id, 'current'],
  ]);
  assert.equal(rowsOf('text_version_page', 'page_id').length, 6);
  assert.equal(rowsOf('text_page').length, 6);
});

const flagOf = (region: Row = word): Row => ({ kind: 'hidden_or_differing_text', region });

test('reading: read_store keeps where the words of a page are from, and a flag of the new version for each page that has one [FR-P4-129, FR-P4-075]', async () => {
  const made = placed({ state: 'reading' });
  const [one = '', two = '', three = ''] = made.pages;
  // Lies on its side: the region is of the page as it lies then, which is 2,200 wide.
  const region = { left: 1900, top: 1600, width: 300, height: 100 };
  const pages = [
    readPage(one, { text_source: 'text_layer' }),
    readPage(two, { text_source: 'text_layer', flags: [flagOf(region)], turn: 90 }),
    readPage(three, { flags: [flagOf()] }),
  ];
  const { outcome, text_version } = await ask('store', made.part, reading(pages));
  assert.equal(outcome, 'ready');
  assert.deepEqual(
    pagesOf().map((page) => page.text_source),
    ['text_layer', 'text_layer', 'scan'],
  );
  const row = {
    ...{ firm_id: firmA, practice_id: a1, part_id: made.part, text_version_id: text_version },
    ...{ flag_kind: 'hidden_or_differing_text', raised_by: 'embedded_text_comparison' },
    ...{ hit_kind: null, permitted_patient_id: null, decision: null, resolved_by: null },
    ...{ resolved_at: null, state: 'open', version: 1 },
  };
  const flags = rowsOf('text_flag', 'page_id').map(({ id, ...of }) => (assert.ok(id), of));
  const expected = [
    { ...row, page_id: two, region },
    { ...row, page_id: three, region: word },
  ];
  assert.deepEqual(
    flags,
    expected.sort((a, b) => (a.page_id < b.page_id ? -1 : 1)),
  );
  // The next reading raises its own, and nobody has looked at the earlier ones.
  server.sql(name, `UPDATE files.part SET state = 'reading' WHERE id = '${made.part}'`);
  const again = [readPage(one, { flags: [flagOf()] }), readPage(two), readPage(three)];
  const next = await ask('store', made.part, reading(again));
  assert.deepEqual(
    rowsOf('text_flag').map((of) => of.text_version_id === next.text_version),
    [false, false, true],
  );
});

test('reading: a document that is held for a card has no flag, as it has no text [FR-P4-145, FR-P4-129]', async () => {
  const made = placed({ state: 'reading', pages: 2 });
  const [one = '', two = ''] = made.pages;
  const card = { kind: 'card', area: word };
  const pages = [readPage(one, { flags: [flagOf()] }), without(two, 'proposed', [card])];
  assert.equal((await ask('store', made.part, reading(pages))).outcome, 'held');
  assert.deepEqual([rowsOf('text_flag'), rowsOf('text_version')], [[], []]);
});

test('reading: a blank page has its kind and no text, and the version lists the others [FR-P4-012]', async () => {
  const made = placed({ state: 'reading' });
  const [one = '', two = '', three = ''] = made.pages;
  // A page that shows a cheque is told to be one, whatever is left of it when it is covered.
  mask(three, null);
  server.sql(name, `UPDATE files.page SET page_kind = 'cheque' WHERE id = '${three}'`);
  await ask(
    'store',
    made.part,
    reading([readPage(one), without(two, 'blank'), without(three, 'blank')]),
  );
  assert.deepEqual(
    pagesOf().map((page) => [page.page_kind, page.text_source, page.reading_confidence]),
    [
      [null, 'scan', 0.874],
      ['blank_or_separator', 'none', null],
      ['cheque', 'none', null],
    ],
  );
  assert.deepEqual(
    rowsOf('text_version_page', 'page_id').map((row) => row.page_id),
    [one],
  );
  assert.deepEqual(stageOf(made.part).slice(0, 3), ['ready', 0, null]);
});

const cheque = { kind: 'cheque', area: word };
const card = { kind: 'card', area: { left: 5, top: 6, width: 7, height: 8 } };

test('reading: a cheque that is proposed gives a mask that waits, and no text of its page [FR-P4-141]', async () => {
  const made = placed({ state: 'reading' });
  const [one = '', two = '', three = ''] = made.pages;
  const more = { ...cheque, area: { ...word, top: 900 } };
  const pages = [readPage(one), without(two, 'proposed', [cheque, more]), readPage(three)];
  assert.equal((await ask('store', made.part, reading(pages))).outcome, 'ready');
  const masks = rowsOf('page_mask').map(({ id, ...row }) => (assert.ok(id), row));
  const row = {
    ...{ firm_id: firmA, practice_id: a1, page_id: two, whole_page: false, reason: 'cheque' },
    ...{ proposed_by_code: true, marked_by: null, confirmed_by: null, confirmed_under: null },
    ...{ confirmed_at: null, replaces_id: null, change_request_id: null, state: 'proposed' },
  };
  assert.deepEqual(
    masks.sort((a, b) => Number((a.area as Row).top) - Number((b.area as Row).top)),
    [
      { ...row, area: word },
      { ...row, area: more.area },
    ],
  );
  const page = rowOf('page', two);
  assert.deepEqual(
    [page.mask_state, page.page_kind, page.text_source, page.reading_confidence],
    ['proposed', 'cheque', 'none', null],
  );
  assert.deepEqual(
    rowsOf('text_version_page', 'page_id')
      .map((of) => of.page_id)
      .sort(),
    [one, three].sort(),
  );
  // It waits for a person, so the next reading says nothing of it, and that is no gap.
  server.sql(name, `UPDATE files.part SET state = 'reading' WHERE id = '${made.part}'`);
  const rest = reading([readPage(one), readPage(three)]);
  assert.equal((await ask('store', made.part, rest)).outcome, 'ready');
  assert.equal(rowsOf('page_mask').length, 2);
});

test('reading: a page that shows a card stays one when it is read blank and when a cheque is proposed on it [FR-P4-145]', async () => {
  const made = placed({ state: 'reading', pages: 2 });
  const [one = '', two = ''] = made.pages;
  server.sql(name, `UPDATE files.page SET page_kind = 'card' WHERE part_id = '${made.part}'`);
  const pages = [without(one, 'blank'), without(two, 'proposed', [cheque])];
  assert.equal((await ask('store', made.part, reading(pages))).outcome, 'ready');
  assert.deepEqual(
    pagesOf().map((page) => page.page_kind),
    ['card', 'card'],
  );
});

test('reading: a card that is proposed holds the part and its file, and there is no text version [FR-P4-145]', async () => {
  const made = placed({ state: 'reading', attempts: 1 });
  const [one = '', two = '', three = ''] = made.pages;
  const pages = [
    readPage(one),
    without(two, 'proposed', [cheque, card]),
    without(three, 'proposed', [cheque]),
  ];
  assert.deepEqual(await ask('store', made.part, reading(pages)), {
    ...{ outcome: 'held', text_version: null },
  });
  // The reading itself came to its end: what failed before counts no more.
  assert.deepEqual(stageOf(made.part), ['held', 0, 'card_data', 2]);
  const file = rowOf('received_file', made.file);
  assert.deepEqual([file.state, file.version], ['held_unread', 2]);
  assert.deepEqual([rowsOf('text_version'), rowsOf('text_version_page', 'page_id')], [[], []]);
  assert.deepEqual(rowsOf('text_version_state', 'changed_at'), []);
  assert.deepEqual(
    pagesOf().map((page) => [page.mask_state, page.page_kind]),
    [
      ['none', null],
      ['proposed', 'card'],
      ['proposed', 'cheque'],
    ],
  );
  // A document whose file is erased, and one whose file is on another way, are held alone.
  const erased = placed({ state: 'reading', pages: 1 });
  server.sql(
    name,
    `UPDATE files.page SET received_file_id = NULL WHERE part_id = '${erased.part}';
     UPDATE files.part SET received_file_id = NULL WHERE id = '${erased.part}'`,
  );
  const quarantined = placed({ state: 'reading', pages: 1, file: 'quarantined' });
  for (const { part, pages: ids } of [erased, quarantined]) {
    const held = reading(ids.map((id) => without(id, 'proposed', [card])));
    assert.equal((await ask('store', part, held)).outcome, 'held');
    assert.deepEqual(stageOf(part).slice(0, 3), ['held', 0, 'card_data']);
  }
  assert.equal(rowOf('received_file', quarantined.file).state, 'quarantined');
});

test('reading: when a page is turned, each mask of it moves with it: the old one is replaced by one in its place [LD-F-37, LD-F-68, FR-P4-144]', async () => {
  // Of a page of 1700 by 2200 points, by hand for each turn.
  const area = { left: 100, top: 200, width: 300, height: 50 };
  for (const [turn, moved] of [
    [90, { left: 1950, top: 100, width: 50, height: 300 }],
    [180, { left: 1300, top: 1950, width: 300, height: 50 }],
    [270, { left: 200, top: 1300, width: 50, height: 300 }],
  ] as const) {
    const made = placed({ state: 'reading', pages: 1 });
    const [page = ''] = made.pages;
    const confirmed = {
      ...{ proposed_by_code: true, marked_by: null, confirmed_by: people.lead.account },
      ...{ confirmed_under: 'file.classify.confirm', confirmed_at: '2027-01-15T12:00:00+00:00' },
    };
    const old = mask(page, area, confirmed);
    const whole = mask(page, null);
    const removed = mask(page, { ...area, left: 7 }, { state: 'removed' });
    server.sql(name, `UPDATE files.page SET mask_state = 'in_force' WHERE id = '${page}'`);
    await ask('store', made.part, reading([readPage(page, { turn })]));
    const masks = rowsOf('page_mask').filter((row) => row.page_id === page);
    const [added, ...others] = masks.filter(
      ({ id }) => ![old, whole, removed].includes(String(id)),
    );
    assert.deepEqual(others, [], String(turn));
    const { id, ...row } = added ?? assert.fail();
    assert.ok(id);
    assert.deepEqual(row, {
      ...{ firm_id: firmA, practice_id: a1, page_id: page, whole_page: false, area: moved },
      ...{ reason: 'cheque', ...confirmed, replaces_id: old, change_request_id: null },
      state: 'in_force',
    });
    const stateOf = (of: string): unknown => masks.find((one) => one.id === of)?.state;
    assert.deepEqual([old, whole, removed].map(stateOf), ['replaced', 'in_force', 'removed']);
    const { turn_corrected, mask_state } = rowOf('page', page);
    assert.deepEqual([turn_corrected, mask_state], [turn, 'in_force']);

    // A page that stands as it stood keeps its masks.
    server.sql(name, `UPDATE files.part SET state = 'reading' WHERE id = '${made.part}'`);
    await ask('store', made.part, reading([readPage(page, { turn })]));
    assert.equal(rowsOf('page_mask').filter((of) => of.page_id === page).length, masks.length);
  }
  // In the middle of the page it lies where it lay, and from a turn to another it moves by the
  // difference, in the page as it lies.
  const made = placed({ state: 'reading', pages: 3 });
  const [one = '', two = '', three = ''] = made.pages;
  mask(three, { left: 1950, top: 100, width: 50, height: 300 });
  mask(one, { left: 800, top: 1000, width: 100, height: 200 });
  mask(two, { left: 1950, top: 100, width: 50, height: 300 });
  server.sql(name, `UPDATE files.page SET turn_corrected = 90 WHERE id IN ('${two}', '${three}')`);
  const pages = [
    readPage(one, { turn: 180 }),
    readPage(two, { turn: 180 }),
    readPage(three, { turn: 270 }),
  ];
  await ask('store', made.part, reading(pages));
  const standing = (page: string): unknown[] =>
    rowsOf('page_mask')
      .filter((row) => row.page_id === page && row.state === 'in_force')
      .map((row) => row.area);
  assert.deepEqual(standing(one), [{ left: 800, top: 1000, width: 100, height: 200 }]);
  assert.deepEqual(standing(two), [{ left: 1300, top: 1950, width: 300, height: 50 }]);
  // Upside down from its side: of a page that lies 2200 by 1700.
  assert.deepEqual(standing(three), [{ left: 200, top: 1300, width: 50, height: 300 }]);
});

test('reading: masks that exchange places when their page is turned, and one that moves to where another lay, are each in force once [LD-F-72, LD-F-37, FR-P4-144]', async () => {
  // Of a page of 1700 by 2200 points, by hand: a head and a foot of one height on a page that
  // lies upside down, and a square that a quarter turn brings to where another one was.
  const foot = { left: 0, top: 2100, width: 1700, height: 100 };
  const head = { left: 0, top: 0, width: 1700, height: 100 };
  const [low, high, right] = [
    { left: 100, top: 2000, width: 100, height: 100 },
    { left: 100, top: 100, width: 100, height: 100 },
    { left: 2000, top: 100, width: 100, height: 100 },
  ];
  for (const [turn, moves] of [
    [
      180,
      [
        [head, foot],
        [foot, head],
      ],
    ],
    [
      90,
      [
        [low, high],
        [high, right],
      ],
    ],
  ] as const) {
    const made = placed({ state: 'reading', pages: 1 });
    const [page = ''] = made.pages;
    const old = moves.map(([area]) => mask(page, area));
    const stored = await ask('store', made.part, reading([readPage(page, { turn })]));
    assert.equal(stored.outcome, 'ready');
    const masks = rowsOf('page_mask').filter((row) => row.page_id === page);
    assert.equal(masks.length, 4);
    old.forEach((id, at) => {
      const next = masks.filter((row) => row.replaces_id === id);
      assert.deepEqual(
        next.map((row) => [row.state, row.area]),
        [['in_force', moves[at]?.[1]]],
      );
      assert.equal(masks.find((row) => row.id === id)?.state, 'replaced');
    });
  }
});

test('reading: a page that is turned loses the image that was kept of it, which lies the old way, and one that stays keeps it [LD-F-72, FR-P4-144]', async () => {
  const made = placed({ state: 'reading', pages: 2 });
  const images = made.pages.map((page) => {
    const image = randomUUID();
    server.sql(
      name,
      `${objectSql(image, 'page', page, firmA, a1)};
       UPDATE files.page SET masked_image = '${image}', image_hash = '${plainHash(3)}' WHERE id = '${page}'`,
    );
    return image;
  });
  const [one = '', two = ''] = made.pages;
  await ask('store', made.part, reading([readPage(one, { turn: 180 }), readPage(two)]));
  assert.deepEqual(
    pagesOf().map((page) => [page.masked_image, page.image_hash]),
    [
      [null, null],
      [images[1], plainHash(3)],
    ],
  );
  // The object of the one that is gone stays until it is swept.
  assert.equal(rowOf('stored_object', images[0] ?? '').state, 'stored');
});

test('reading: a page whose proposal was decided while its document was read is one that changed [LD-F-72, FR-P4-144]', async () => {
  const made = placed({ state: 'reading' });
  const [one = '', two = '', three = ''] = made.pages;
  const proposal = mask(two, word, { state: 'proposed', proposed_by_code: true, marked_by: null });
  const rest = [readPage(one), readPage(three)];
  const request = randomUUID();
  const decide = (state: string): string =>
    server.sql(
      name,
      `UPDATE files.page_mask SET state = 'removed', change_request_id = '${request}' WHERE id = '${proposal}';
       UPDATE files.page SET mask_state = '${state}' WHERE id = '${two}'`,
    );
  for (const state of ['in_force', 'none']) {
    decide(state);
    assert.equal(
      await refusal(ask('store', made.part, reading(rest, { waiting: [two] }))),
      'check 23514 page_changed',
      state,
    );
    // Nobody left it out for a person: it was forgotten.
    assert.equal(await refusal(ask('store', made.part, reading(rest))), 'check 23514');
  }
  // One that was read and is proposed now has changed too.
  server.sql(
    name,
    `UPDATE files.page SET version = 2, mask_state = 'proposed' WHERE id = '${one}'`,
  );
  const stale = [{ ...rest[0], version: 1 }, readPage(two), rest[1] ?? {}];
  assert.equal(await refusal(ask('store', made.part, reading(stale))), 'check 23514 page_changed');
  assert.deepEqual(stageOf(made.part), ['reading', 0, null, 1]);
});

test('reading: what is told of a reading is whole and of the document, or nothing of it is kept [FR-P4-012, SR-P4-007, NFR-ISO]', async () => {
  const made = placed({ state: 'reading' });
  const [one = '', two = '', three = ''] = made.pages;
  const [strange = ''] = placed({ state: 'reading', pages: 1 }).pages;
  const rest = (): Row[] => [readPage(two), readPage(three)];
  const text = (more: Row): unknown[] => reading([readPage(one, {}, more), ...rest()]);
  const proposing = (proposals: Row[], more: Row = {}): unknown[] =>
    reading([without(one, 'proposed', proposals, more), ...rest()]);
  const at = (area: Row): unknown[] => proposing([{ kind: 'cheque', area }]);
  const plain = 'check 23514';
  for (const [given, said] of [
    [[null], plain],
    [['[]'], plain],
    [reading([]), plain],
    [reading([readPage(one)], { pages: {} }), plain],
    // Each page of the document, and once.
    [reading(rest()), plain],
    [reading([readPage(one), readPage(one), ...rest()]), plain],
    [reading([readPage(one), ...rest(), readPage(strange)]), plain],
    [reading([readPage(strange), ...rest()]), plain],
    // Who changed the page since may have masked what was read.
    [reading([readPage(one, { version: 2 }), ...rest()]), `${plain} page_changed`],
    [reading([readPage(one, { version: null }), ...rest()]), `${plain} page_changed`],
    [reading([readPage(one, { outcome: 'made_up' }), ...rest()]), plain],
    [reading([readPage(one, { outcome: null }), ...rest()]), plain],
    [reading([readPage(one, { outcome: 'blank' }), ...rest()]), plain],
    [reading([without(one, 'read'), ...rest()]), plain],
    [reading([without(one, 'blank', [cheque]), ...rest()]), plain],
    [reading([readPage(one, { proposals: [cheque] }), ...rest()]), plain],
    [reading([readPage(one, { turn: 45 }), ...rest()]), plain],
    [reading([readPage(one, { turn: null }), ...rest()]), plain],
    [
      reading([readPage(one, { drawing_version: 'pd1' }), ...rest()]),
      `${plain} page_drawing_version`,
    ],
    [text({ confidence: 1.1 }), `${plain} page_reading_confidence`],
    [text({ content_hash: plainHash(1) }), `${plain} text_page_content_hash`],
    [text({ raw_picture_hash: keyedHash(1) }), `${plain} text_version_page_raw_picture_hash`],
    // The words of a page are in an object of that page.
    [text({ object: wordsOf(two) }), plain],
    [text({ object: wordsOf(one, { type: 'part' }) }), plain],
    [text({ object: wordsOf(one, { practice: a2 }) }), plain],
    [text({ object: made.ofPart }), plain],
    [text({ object: null }), plain],
    [text({ not_read_areas: {} }), `${plain} text_page_not_read_areas`],
    [proposing([]), plain],
    [proposing([{ kind: 'other', area: word }]), plain],
    [proposing([{ kind: null, area: word }]), plain],
    [at({ ...word, left: 1401 }), plain],
    [at({ ...word, top: 2161 }), plain],
    [proposing([{ kind: 'cheque', area: null }]), plain],
    [at({ left: 1 }), plain],
    [
      reading([readPage(one), ...rest()], { reader_version: 'rd1' }),
      `${plain} text_version_reader_version`,
    ],
    [reading([readPage(one), ...rest()], { reader_version: null }), 'check 23502'],
    [
      reading([readPage(one), ...rest()], { content_hash: plainHash(1) }),
      `${plain} text_version_content_hash`,
    ],
  ] as const) {
    assert.equal(await refusal(ask('store', made.part, [...given])), said, JSON.stringify(given));
    assert.deepEqual(stageOf(made.part), ['reading', 0, null, 1]);
    assert.deepEqual(
      [rowsOf('text_page'), rowsOf('text_version'), rowsOf('page_mask'), rowsOf('text_flag')],
      [[], [], [], []],
    );
  }
  // An area is of the page as it lies after its turn.
  const low = { kind: 'cheque', area: { left: 1900, top: 1600, width: 300, height: 100 } };
  assert.equal(await refusal(ask('store', made.part, proposing([low]))), plain);
  assert.equal(await refusal(ask('store', made.part, proposing([low], { turn: 90 }))), 'done');
});

test('reading: a page that was read says where its words are from and has one flag at the most, within it; any other says neither [FR-P4-129, SR-P4-007]', async () => {
  const made = placed({ state: 'reading' });
  const [one = '', two = '', three = ''] = made.pages;
  const cheque = { kind: 'cheque', area: word };
  const flagged = (flags: unknown): Row => readPage(one, { flags });
  const wrong: Row[] = [
    ...[null, 'none', 'made_up'].map((text_source) => readPage(one, { text_source })),
    without(one, 'blank', [], { text_source: 'scan' }),
    without(one, 'blank', [], { flags: [flagOf()] }),
    without(one, 'blank', [], { flags: null }),
    without(one, 'proposed', [cheque], { text_source: 'text_layer' }),
    without(one, 'proposed', [cheque], { flags: [flagOf()] }),
    ...[null, {}, 'made_up', [flagOf(), flagOf()], [null], [[]]].map(flagged),
    flagged([{ kind: 'several_patients', region: word }]),
    flagged([{ region: word }]),
    flagged([{ kind: 'hidden_or_differing_text' }]),
    flagged([{ kind: 'hidden_or_differing_text', region: null }]),
    flagged([{ ...flagOf(), more: 1 }]),
    // The page is 1,700 by 2,200, and the region 300 by 40.
    flagged([flagOf({ ...word, left: 1401 })]),
    flagged([flagOf({ ...word, top: 2161 })]),
    flagged([flagOf({ left: 1 })]),
  ];
  const told = async (page: Row): Promise<string> =>
    refusal(ask('store', made.part, reading([page, readPage(two), readPage(three)])));
  for (const page of wrong) {
    assert.equal(await told(page), 'check 23514', JSON.stringify(page));
    assert.deepEqual(stageOf(made.part), ['reading', 0, null, 1]);
  }
  const flat = flagged([flagOf({ ...word, width: 0 })]);
  assert.equal(await told(flat), 'check 23514 text_flag_region');
  assert.deepEqual([rowsOf('text_flag'), rowsOf('text_version')], [[], []]);
  assert.equal(await told(flagged([flagOf({ ...word, left: 1400, top: 2160 })])), 'done');
});

test('reading: each function refuses a change Table 6 does not list [ST-P4-024]', async () => {
  const others = ['waiting', 'ready', 'needs_attention', 'held', 'failed', 'removed'];
  for (const state of [...others, 'quarantined', 'replaced_by_split', 'being_erased']) {
    const made = placed({ state, pages: 1 });
    const [page] = made.pages;
    const was = stageOf(made.part);
    const record = [page, randomUUID(), 1, Buffer.alloc(32), randomUUID()];
    for (const [of, given] of [
      ['object', []],
      ['record', record],
      ['fail', ['worker_failed']],
      ['store', wholeReading(made)],
    ] as const) {
      assert.equal(
        await refusal(ask(of, made.part, [...given])),
        'check 23514 part_not_reading',
        `${of} ${state}`,
      );
      assert.deepEqual(stageOf(made.part), was);
    }
  }
  assert.deepEqual([rowsOf('text_version'), rowsOf('text_page')], [[], []]);
});

/** Lets a held document go, as a person of the firm with these permissions. */
const permission = 'file.classify.confirm';
const letGo = (
  part: string,
  {
    who = 'biller',
    practices = a1,
    kind = 'staff',
    permissions = [permission, 'file.view'],
    mark = 'assigned',
  }: {
    who?: Person;
    practices?: string;
    kind?: string;
    permissions?: string[];
    /** How far the first of them reaches; the others reach the practices. */
    mark?: string;
  } = {},
): string => {
  const { firm, account } = people[who];
  const session = ['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL';
  const marks = permissions.map((_, at) => (at === 0 ? mark : 'assigned')).join();
  return server.sql(
    name,
    `BEGIN;
     DO $$ BEGIN PERFORM platform.scope_write('${firm}', '${account}', '${kind}', 'person', false, '{${practices}}', '{${permissions.join()}}', '{${marks}}', ${session}, 'mask.confirm'); END $$;
     SET LOCAL ROLE rcm_application;
     SELECT outcome FROM files.read_release('${part}');
     COMMIT;`,
  );
};

test('reading: read_release lets a held part be read again once nothing of it is proposed [FR-P4-145, ST-P4-024]', async () => {
  const made = placed({ state: 'reading', pages: 2 });
  const [one = '', two = ''] = made.pages;
  const pages = [without(one, 'proposed', [card]), without(two, 'proposed', [cheque])];
  await ask('store', made.part, reading(pages));
  const decide = (page: string): string =>
    server.sql(
      name,
      `UPDATE files.page_mask SET state = 'in_force', confirmed_by = '${people.lead.account}',
              confirmed_at = clock_timestamp() WHERE page_id = '${page}'`,
    );
  assert.equal(letGo(made.part), 'not_now');
  decide(one);
  assert.equal(letGo(made.part), 'not_now');
  assert.deepEqual(stageOf(made.part), ['held', 0, 'card_data', 2]);
  decide(two);
  assert.equal(letGo(made.part), 'released');
  assert.deepEqual(stageOf(made.part), ['waiting', 0, 'reader_down', 3]);
  assert.equal((await ask('begin', made.part)).outcome, 'begun');

  for (const wanted of [
    { state: 'waiting', reason: 'reader_down' },
    { state: 'reading' },
    { state: 'ready' },
    { state: 'failed', reason: 'worker_failed' },
    // Held for another reason, which this does not end.
    { state: 'held', reason: 'confidence_low' },
    { state: 'held' },
  ]) {
    const other = placed(wanted);
    const was = stageOf(other.part);
    assert.throws(() => letGo(other.part), /conflict/, JSON.stringify(wanted));
    assert.deepEqual(stageOf(other.part), was);
  }
  // What is in quarantine is seen by nobody.
  assert.throws(() => letGo(placed({ state: 'quarantined' }).part), /not_found/);
});

test('reading: read_release is for a person of the staff who may confirm a kind for the practice, and may open the document [SR-P4-029, FR-P4-133, NFR-ISO]', () => {
  const held = { state: 'held', reason: 'card_data' };
  const made = placed(held);
  const denied = /only by a person who may/;
  for (const kind of ['job', 'portal', 'operator', 'platform', 'link']) {
    assert.throws(() => letGo(made.part, { kind }), denied, kind);
  }
  assert.throws(() => letGo(made.part, { permissions: ['file.view'] }), denied);
  // The scope holds the permission and the practice, and the one does not reach the other.
  assert.throws(() => letGo(made.part, { mark: 'own' }), denied);
  // What a person may not see has one answer with what is not there.
  const hidden = /not_found/;
  assert.throws(() => letGo(randomUUID()), hidden);
  assert.throws(() => letGo(made.part, { practices: a2 }), hidden);
  assert.throws(() => letGo(made.part, { permissions: [permission] }), hidden);
  assert.throws(() => letGo(made.part, { who: 'elsewhere', practices: b1 }), hidden);
  const restricted = placed(held);
  server.sql(
    name,
    `UPDATE files.part SET document_kind = 'fee_schedule', restricted_kind = 'fee_schedule' WHERE id = '${restricted.part}'`,
  );
  assert.throws(() => letGo(restricted.part), hidden);
  assert.deepEqual(stageOf(restricted.part), ['held', 0, 'card_data', 1]);
  assert.equal(
    letGo(restricted.part, { permissions: [permission, 'feeschedule.view'] }),
    'released',
  );
  assert.equal(letGo(made.part), 'released');
});

const stepCalls = (made: TestPart): Record<Name, string> => ({
  begin: `SELECT outcome FROM files.read_begin('${made.part}')`,
  object: `SELECT state FROM files.read_object('${made.part}')`,
  record: `SELECT files.text_object_record('${made.part}', '${made.pages[0] ?? ''}', gen_random_uuid(), 1, sha256('a'), gen_random_uuid())`,
  fail: `SELECT outcome FROM files.read_fail('${made.part}', 'worker_failed')`,
  store: `SELECT outcome FROM files.read_store('${made.part}', '${String(wholeReading(made)[0])}')`,
});
/** A call of the login of the step, under a scope that a superuser writes; nothing is kept. */
const under = (
  call: string,
  { firm = firmA, account = people.biller.account, kind = 'job', all = false, practices = a1 } = {},
): string =>
  server.sql(
    name,
    `BEGIN;
     DO $$ BEGIN PERFORM platform.scope_write('${firm}', '${account}', '${kind}', 'person', ${String(all)}, '{${all ? '' : practices}}', '{}', '{}', ${['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL'}, 'file.read'); END $$;
     SET LOCAL ROLE ${jobLogin}; ${call}; ROLLBACK;`,
  );

test('reading: no login role writes the five text tables, and none reads them: the functions of their owner are the only door [SR-P4-029]', () => {
  const made = placed({ state: 'reading' });
  for (const [of, call] of Object.entries(stepCalls(made))) {
    assert.doesNotThrow(() => under(call), of);
    assert.doesNotThrow(() => under(call, { all: true }), of);
    for (const kind of ['staff', 'portal', 'operator', 'platform', 'link']) {
      const said = /a document is read under the scope of a step/;
      assert.throws(() => under(call, { kind }), said, `${of} ${kind}`);
    }
    const alone = `BEGIN; SET LOCAL ROLE ${jobLogin}; ${call}; ROLLBACK;`;
    assert.throws(() => server.sql(name, alone), /under the scope of a step/, of);
  }
  const fiveTables = ['text_version', 'text_version_state', 'text_version_page', 'text_page'];
  const mayUse = server.sql(
    name,
    `SELECT count(*) FROM pg_roles r, unnest('{${[...fiveTables, 'confirmed_word'].join()}}'::text[]) AS t (name),
            unnest('{SELECT,INSERT,UPDATE,REFERENCES}'::text[]) AS w (may)
      WHERE r.rolcanlogin AND NOT r.rolsuper AND has_any_column_privilege(r.oid, 'files.' || t.name, w.may)`,
  );
  assert.equal(mayUse, '0');
  const callers = (pattern: string): string =>
    server.sql(
      name,
      `SELECT string_agg(DISTINCT p.proname || ' ' || r.rolname, ', ' ORDER BY p.proname || ' ' || r.rolname)
         FROM pg_proc p, pg_roles r
        WHERE p.pronamespace = 'files'::regnamespace AND p.proname ~ '${pattern}'
          AND r.rolcanlogin AND NOT r.rolsuper AND has_function_privilege(r.oid, p.oid, 'EXECUTE')`,
    );
  assert.equal(
    callers('^(read_|text_)'),
    [
      ...['begin', 'fail', 'object'].map((of) => `read_${of} ${jobLogin}`),
      'read_release rcm_application',
      `read_store ${jobLogin}`,
      `text_object_record ${jobLogin}`,
    ].join(', '),
  );
});

test('reading: a part of another firm, of a practice that the step lacks, and one that is not there are refused by every function [SR-P4-029, NFR-ISO, LD-F-61]', async () => {
  const made = placed({ state: 'reading' });
  const ofB = { firm: firmB, account: people.elsewhere.account, all: true };
  for (const [of, call] of Object.entries(stepCalls(made))) {
    // The wall of the function, and not the policy behind it, is what says so.
    assert.throws(() => under(call, ofB), /the part is not one of the firm/, of);
    const wrong = /the part is not one of the practices of the scope/;
    assert.throws(() => under(call, { practices: a2 }), wrong, of);
    assert.doesNotThrow(() => under(call, { practices: `${a1},${a2}` }), of);
  }
  const by = { who: 'elsewhere', practice: b1 } as const;
  const record = [randomUUID(), randomUUID(), 1, Buffer.alloc(32), randomUUID()];
  const given = { begin: [], object: [], record, fail: ['worker_failed'], store: ['{}'] };
  for (const of of Object.keys(given) as Name[]) {
    assert.equal(await refusal(ask(of, made.part, given[of], by)), 'denied 42501', of);
    assert.equal(await refusal(ask(of, randomUUID(), given[of])), 'denied 42501', of);
  }
  // Its words are sealed with the key of a practice, so one of none is not read.
  server.sql(
    name,
    `UPDATE files.part SET practice_id = NULL, document_kind = 'insurer_reference_document' WHERE id = '${made.part}'`,
  );
  const begin = stepCalls(made).begin;
  assert.throws(() => under(begin), /practices of the scope/);
  assert.throws(() => under(begin, { all: true }), /the practice of the part is not known/);
  assert.deepEqual(stageOf(made.part), ['reading', 0, null, 1]);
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

test('locks: a reading holds the file, then the part, then its pages, and another on one of them waits [ADR-055, ST-P4-024]', async () => {
  const made = placed();
  const [page = ''] = made.pages;
  const on = {
    file: `UPDATE files.received_file SET state = state WHERE id = '${made.file}'`,
    part: `UPDATE files.part SET state = state WHERE id = '${made.part}'`,
    page: `UPDATE files.page SET version = version WHERE id = '${page}'`,
  };
  const first = takenStep(server, name, made.part, { kind: 'file.read' });
  await jobs.inStep(first.step, first.token, async (tx) => {
    await tx.query(calls.begin, [made.part]);
    assert.deepEqual([on.file, on.part, on.page].map(waits), [true, true, true]);
    return { value: null, end: 'finish' };
  });
  assert.deepEqual([on.file, on.part, on.page].map(waits), [false, false, false]);
  // Which place each has is in the one order; the text of the function takes them in it.
  const lockedBy = (signature: string): (string | undefined)[] => {
    const body = server.sql(
      name,
      `SELECT prosrc FROM pg_proc WHERE oid = 'files.${signature}'::regprocedure`,
    );
    const locks = body.matchAll(/FROM files\.(\w+) AS \w+(?:(?!;)[\s\S])*?FOR NO KEY UPDATE/g);
    return [...locks].map(([, table]) => table);
  };
  assert.deepEqual(lockedBy('read_held(uuid,boolean)'), ['received_file', 'part']);
  // Each takes the file and the document first, by `read_held`.
  for (const changesPages of ['read_begin(uuid)', 'read_store(uuid,jsonb)']) {
    assert.deepEqual(lockedBy(changesPages), ['page'], changesPages);
  }
});

test('reading: a new version is current and the one before it superseded, by the insert of the owner alone [FR-P4-077, LD-F-66]', () => {
  const made = placed({ pages: 1 });
  const insert = (id: string, number: number, earlier: string): string =>
    `INSERT INTO files.text_version (id, firm_id, practice_id, part_id, version_number, content_hash, made_by, reader_version, previous_id)
     VALUES ('${id}', '${firmA}', '${a1}', '${made.part}', ${String(number)}, '${keyedHash(1)}', 'reading', '${reader}', ${earlier})`;
  const byOwner = (sql: string): string =>
    server.sql(
      name,
      `BEGIN;
       DO $$ BEGIN PERFORM platform.scope_write('${firmA}', '${people.biller.account}', 'job', 'person', true, '{}', '{}', '{}', NULL, 'file.read'); END $$;
       SET LOCAL ROLE rcm_owner_files; ${sql}; COMMIT;`,
    );
  const [first, second] = [randomUUID(), randomUUID()];
  byOwner(insert(first, 1, 'NULL'));
  byOwner(insert(second, 2, `'${first}'`));
  assert.deepEqual(
    rowsOf('text_version_state', 'changed_at').map((row) => [
      ...[row.text_version_id, row.state, row.part_id, row.firm_id, row.practice_id],
    ]),
    [
      [first, 'superseded', made.part, firmA, a1],
      [second, 'current', made.part, firmA, a1],
    ],
  );
  // A version is a fact: nobody changes one, and no state of one is written by hand.
  assert.throws(
    () => byOwner(`UPDATE files.text_version SET version_number = 9 WHERE id = '${first}'`),
    /permission denied/,
  );
  assert.throws(
    () => byOwner(`UPDATE files.text_version_state SET part_id = part_id`),
    /permission denied/,
  );
});

test('reading: the rows of a text are held to their form by the database [FR-P4-012, FR-P4-075, FR-P4-077]', () => {
  const made = placed({ pages: 1 });
  const [page = ''] = made.pages;
  const refusedBy = (table: string, row: Row): string | null => {
    const values = Object.values(row).map((value) =>
      value === null ? 'NULL' : `'${typeof value === 'string' ? value : JSON.stringify(value)}'`,
    );
    try {
      server.sql(
        name,
        `BEGIN; INSERT INTO files.${table} (${Object.keys(row).join()}) VALUES (${values.join()}); ROLLBACK;`,
      );
      return null;
    } catch (error) {
      return /constraint "(\w+)"|column "(\w+)"/.exec(String(error))?.slice(1).find(Boolean) ?? '';
    }
  };
  const version = {
    ...{ firm_id: firmA, practice_id: a1, part_id: made.part, version_number: 1 },
    ...{ content_hash: keyedHash(1), made_by: 'reading', reader_version: reader },
  };
  const correction = { made_by: 'correction', corrected_by: people.biller.account };
  for (const [more, constraint] of [
    [{}, null],
    [correction, null],
    [{ version_number: 0 }, 'text_version_version_number'],
    [{ content_hash: plainHash(1) }, 'text_version_content_hash'],
    [{ made_by: 'hand' }, 'text_version_made_by'],
    [{ made_by: 'correction' }, 'text_version_corrected'],
    [{ corrected_by: people.biller.account }, 'text_version_corrected'],
    [{ reader_version: 'rd1-tess5' }, 'text_version_reader_version'],
    [{ reader_version: `${reader}0` }, 'text_version_reader_version'],
    [
      { reader_version: 'rd1-tess5.5.4.100-eng0123abcd-osd89abcdef' },
      'text_version_reader_version',
    ],
    [{ part_id: randomUUID() }, 'text_version_part'],
    [{ firm_id: firmB, practice_id: b1 }, 'text_version_part'],
    [{ practice_id: b1 }, 'text_version_practice'],
    [{ previous_id: randomUUID() }, 'text_version_previous'],
  ] as const) {
    assert.equal(
      refusedBy('text_version', { ...version, ...more }),
      constraint,
      JSON.stringify(more),
    );
  }
  const text = {
    ...{ firm_id: firmA, practice_id: a1, page_id: page, content_hash: keyedHash(1) },
    object: wordsOf(page),
  };
  const areas = 'text_page_not_read_areas';
  for (const [more, constraint] of [
    [{}, null],
    [{ not_read_areas: [] }, null],
    [{ not_read_areas: Array(500).fill(word) }, null],
    [{ not_read_areas: Array(501).fill(word) }, areas],
    [{ not_read_areas: word }, areas],
    [{ not_read_areas: 'null' }, areas],
    [{ not_read_areas: [[word]] }, areas],
    [{ not_read_areas: [word, 1] }, areas],
    [{ not_read_areas: [{ ...word, left: -1 }] }, areas],
    [{ not_read_areas: [{ ...word, width: 0 }] }, areas],
    [{ not_read_areas: [{ ...word, height: 0 }] }, areas],
    [{ not_read_areas: [{ ...word, top: 0.5 }] }, areas],
    [{ not_read_areas: [{ ...word, top: '1' }] }, areas],
    [{ not_read_areas: [{ ...word, text: 'x' }] }, areas],
    [{ not_read_areas: [{ left: 1, top: 1, width: 1 }] }, areas],
    [{ content_hash: plainHash(1) }, 'text_page_content_hash'],
    [{ restricted_kind: 'other' }, 'text_page_restricted_kind'],
    [{ object: randomUUID() }, 'text_page_object'],
    [{ page_id: randomUUID() }, 'text_page_page'],
  ] as const) {
    assert.equal(refusedBy('text_page', { ...text, ...more }), constraint, JSON.stringify(more));
  }
  const id = randomUUID();
  server.sql(
    name,
    `INSERT INTO files.text_version (id, firm_id, practice_id, part_id, version_number, content_hash, made_by, reader_version)
     VALUES ('${id}', '${firmA}', '${a1}', '${made.part}', 1, '${keyedHash(1)}', 'reading', '${reader}')`,
  );
  const confirmed = {
    ...{ firm_id: firmA, practice_id: a1, text_version_id: id, page_id: page },
    ...{ word_identifier: 1, confirmed_by: people.biller.account },
  };
  assert.equal(refusedBy('confirmed_word', confirmed), null);
  assert.equal(
    refusedBy('confirmed_word', { ...confirmed, word_identifier: 0 }),
    'confirmed_word_word_identifier',
  );
  assert.equal(
    refusedBy('confirmed_word', { ...confirmed, confirmed_by: people.elsewhere.account }),
    'confirmed_word_confirmed_by',
  );
});
