import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import { openDesk, somebodyWaits, type Answer, type Desk, type Row } from './test-support/desk.ts';
import { readers, readerToken, type Reader } from './test-support/documents.ts';
import { a1, a2, b1, firmA, firmB, nowhere } from './test-support/uploads.ts';

const server = startServer();
let name: string;
let desk: Desk;
before(async () => {
  name = await productDatabase(server);
  const pooler = await productPooler(server);
  desk = openDesk({ name, tables, sql: server.sql, url: (login) => pooler.url(name, login) });
  await bringRows(server, name, desk.release);
});
beforeEach(() => {
  desk.clear();
});
after(async () => {
  await desk.end();
  server.stop();
});

const reason = 'An invented lawsuit of Zzyzx Marker';
type Written = Record<string, string | number | null>;
const no = (answer: string) => ({ answer });
const call = (input: Row, who: Reader = 'reviewer', key?: string): Promise<Answer> =>
  desk.call(who, 'hold.set', { reason, ...input }, key);
/** Sets a hold and gives its identifier. */
async function held(input: Row, who?: Reader): Promise<string> {
  const answer = await call(input, who);
  assert.equal(answer.answer, 'ok');
  return String(answer.output?.hold);
}
const listed = async (who: Reader = 'reviewer', more: Row = {}): Promise<Row[]> => {
  const { answer, output } = await desk.call(who, 'hold.list', { limit: 100, ...more });
  assert.equal(answer, 'ok');
  return output?.holds as Row[];
};
const idsOf = (holds: Row[]): unknown[] => holds.map(({ hold }) => hold);
/** What is due and what is held of the clinical notes. */
async function counted(who: Reader = 'reviewer'): Promise<unknown[]> {
  const { output } = await desk.call(who, 'retention.due', {});
  const row = (output?.kinds as Row[]).find(({ kind }) => kind === 'clinical_note');
  return [row?.due, row?.held];
}
/** A clinical note whose period has ended. */
const ended = (more: Row = {}): string =>
  desk.placed({ kind: 'clinical_note', start: desk.back(8), ...more });
const holds = (): Row[] =>
  desk.asked(
    `SELECT scope_kind AS scope, practice_id AS practice, part_id AS part, copied_from_id AS copied,
            reason, set_by, state FROM files.legal_hold ORDER BY id`,
  );
/** What the owner of the functions is refused with when it writes by itself, or `done`. */
function byOwner(sql: string): string {
  try {
    server.sql(name, `BEGIN; SET LOCAL ROLE rcm_owner_files; ${sql}; ROLLBACK;`);
    return 'done';
  } catch (error) {
    const said = String(error);
    return /constraint "(\w+)"/.exec(said)?.[1] ?? /ERROR:\s+(.*)/.exec(said)?.[1] ?? said;
  }
}
const holdOf = (more: Written = {}): string => {
  const row: Written = {
    firm_id: firmA,
    scope_kind: 'firm',
    reason,
    set_by: readers.reviewer.account,
    state: 'active',
    ...more,
  };
  const values = Object.values(row).map((value) =>
    value === null ? 'NULL' : `'${String(value)}'`,
  );
  return `INSERT INTO files.legal_hold (${Object.keys(row).join(', ')}) VALUES (${values.join(', ')})`;
};
/** Makes a function that a person may call and that has the rights of the owner of files. */
const asOwner = (signature: string, body: string): string =>
  server.sql(
    name,
    `CREATE SCHEMA IF NOT EXISTS sample;
     GRANT USAGE ON SCHEMA sample TO rcm_application, rcm_owner_files;
     CREATE FUNCTION sample.${signature} RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ ${body} $$;
     ALTER FUNCTION sample.${signature} OWNER TO rcm_owner_files;
     GRANT EXECUTE ON FUNCTION sample.${signature} TO rcm_application`,
  );
/** Copies the holds of a document as the function of a split does, in the scope of its caller. */
const copied = (from: string, to: string[], firm = firmA): string =>
  server.sql(
    name,
    `BEGIN;
     DO $$ BEGIN PERFORM platform.scope_write('${firm}', '${readers.reviewer.account}', 'staff', 'person',
       true, '{}', '{file.view}', '{firm}', gen_random_uuid(), 'file.check'); END $$;
     SET LOCAL ROLE rcm_owner_files;
     DO $$ BEGIN PERFORM files.holds_copy('${from}', '{${to.join(',')}}'); END $$;
     COMMIT;`,
  );

test('hold.set: a document under hold is absent from retention.due and listed as kept; after a split each new part is under the hold [FR-P4-105]', async () => {
  const [kept, other] = [ended(), ended()];
  assert.deepEqual(await counted(), [2, 0]);
  const hold = await held({ scope: 'document', practice: a1, part: kept });
  // The other document that is due at the same time is not affected.
  assert.deepEqual(await counted(), [1, 1]);
  const [one, ...more] = await listed();
  assert.deepEqual(more, []);
  assert.match(String(one?.set_at), /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(
    { ...one, set_at: null },
    {
      hold,
      scope: 'document',
      practice: a1,
      part: kept,
      copied_from: null,
      reason,
      set_by: readers.reviewer.account,
      set_at: null,
    },
  );
  assert.deepEqual(desk.asked(`SELECT state FROM files.part WHERE id = '${other}'`), [
    { state: 'ready' },
  ]);

  const parts = [ended(), ended()].sort();
  assert.deepEqual(await counted(), [3, 1]);
  copied(kept, parts);
  server.sql(name, `UPDATE files.part SET state = 'replaced_by_split' WHERE id = '${kept}'`);
  assert.deepEqual(await counted(), [1, 2]);
  const copies = desk.asked(
    `SELECT part_id AS part, copied_from_id AS copied, reason, set_by, state,
            set_at = (SELECT set_at FROM files.legal_hold WHERE id = '${hold}') AS is_of_then
       FROM files.legal_hold WHERE id <> '${hold}' ORDER BY part_id`,
  );
  assert.deepEqual(
    copies,
    parts.map((part) => ({
      part,
      copied: hold,
      reason,
      set_by: readers.reviewer.account,
      state: 'active',
      is_of_then: true,
    })),
  );
});

test('holds_copy: a copy of a copy names the first hold, and only the active holds of a document of the firm are copied [FR-P4-105]', () => {
  const [first, second, third, beside] = [ended(), ended(), ended(), ended()];
  const [hold, cleared] = [randomUUID(), randomUUID()];
  const on = { scope_kind: 'document', part_id: first };
  server.sql(
    name,
    `${holdOf({ id: hold, ...on })};
     ${holdOf({ id: cleared, ...on, state: 'cleared', cleared_at: '2027-01-15T12:00:00Z', change_request_id: randomUUID() })};
     ${holdOf({ scope_kind: 'document', part_id: beside })}; ${holdOf()}`,
  );
  copied(first, [second]);
  copied(second, [third]);
  assert.deepEqual(
    holds()
      .filter(({ copied: from }) => from !== null)
      .map(({ part, copied: from }) => [part, from]),
    [
      [second, hold],
      [third, hold],
    ],
  );
  const before = holds();
  const foreign = desk.placed({ firm: firmB, practice: b1 });
  for (const work of [
    () => copied(first, [second, foreign]),
    () => copied(first, [second, nowhere]),
    () => copied(foreign, [second]),
    () => copied(nowhere, [second]),
    () => copied(first, [second], firmB),
  ]) {
    assert.throws(work, /ERROR: {2}not_found/);
  }
  assert.deepEqual(holds(), before);
});

test('hold.set: a hold on the firm, a practice or a document keeps back what it covers and nothing beside it [FR-P4-105]', async () => {
  const [one] = [ended(), ended({ practice: a2 }), ended({ state: 'quarantined' })];
  assert.deepEqual(await counted(), [3, 0]);
  await held({ scope: 'document', practice: a1, part: one });
  assert.deepEqual(await counted(), [2, 1]);
  await held({ scope: 'practice', practice: a1 });
  // One document under two holds is one document.
  assert.deepEqual(await counted(), [1, 2]);
  await held({ scope: 'firm' });
  assert.deepEqual(await counted(), [0, 3]);
  const { output } = await desk.call('reviewer', 'retention.due', {});
  const row = (output?.kinds as Row[]).find(({ kind }) => kind === 'clinical_note');
  assert.equal(row?.oldest_due, null);
  const same = { copied: null, reason, set_by: readers.reviewer.account, state: 'active' };
  assert.deepEqual(holds(), [
    { ...same, scope: 'document', practice: null, part: one },
    { ...same, scope: 'practice', practice: a1, part: null },
    { ...same, scope: 'firm', practice: null, part: null },
  ]);
  // The documents of another firm are under none of them, and one that is cleared holds nothing.
  desk.placed({ firm: firmB, practice: b1, kind: 'clinical_note', start: desk.back(8) });
  assert.deepEqual(await counted('counterpart'), [1, 0]);
  server.sql(
    name,
    `UPDATE files.legal_hold SET state = 'cleared', cleared_at = now(), change_request_id = gen_random_uuid()`,
  );
  assert.deepEqual(await counted(), [3, 0]);
});

test('hold.set: a document that the caller may not see is not there, and neither is one under another practice [FR-P4-130, FR-P4-105]', async () => {
  const [note, contract, beside, removed] = [
    ended(),
    desk.placed({ kind: 'insurer_contract' }),
    ended({ practice: a2 }),
    ended({ state: 'removed' }),
  ];
  const on = (part: string, practice: string | null = a1): Row => ({
    scope: 'document',
    part,
    ...(practice !== null && { practice }),
  });
  for (const [who, input] of [
    ['reviewer', on(contract)],
    ['reviewer', on(beside)],
    ['reviewer', on(removed)],
    ['reviewer', on(note, null)],
    ['reviewer', on(nowhere)],
    ['holder', on(note)],
    ['leader', on(beside)],
    ['leader', on(beside, a2)],
    ['counterpart', on(note)],
    ['counterpart', on(note, b1)],
    ['leader', { scope: 'practice', practice: a2 }],
    ['leader', { scope: 'firm' }],
    ['counterpart', { scope: 'practice', practice: a1 }],
    ['reviewer', { scope: 'practice', practice: nowhere }],
  ] as [Reader, Row][]) {
    assert.deepEqual(await call(input, who), no('not_found'), `${who} ${JSON.stringify(input)}`);
  }
  assert.deepEqual(holds(), []);
  for (const who of ['manager', 'archivist', 'ordinary'] as const) {
    assert.deepEqual(await call(on(note), who), no('refused'), who);
  }
  // In a practice that is assigned the same person sets both.
  await held(on(note), 'leader');
  await held({ scope: 'practice', practice: a1 }, 'leader');
  // A document of the firm is under no practice, and opens with the permission of its kind.
  const manual = desk.placed({ practice: null, kind: 'insurer_reference_document' });
  assert.deepEqual(await call(on(manual, null)), no('not_found'));
  const asks = `SELECT files.hold_set('document', NULL, '${manual}', 'invented') IS NOT NULL`;
  const sees = { permissions: ['file.hold.manage', 'playbook.view'] };
  assert.equal(desk.under('rcm_application', sees, asks), 't');
});

test('hold.set: the scope and what it names fit together, with a reason, and two on one document are two [FR-P4-105]', async () => {
  const part = ended();
  for (const input of [
    { scope: 'firm', practice: a1 },
    { scope: 'firm', part },
    { scope: 'practice' },
    { scope: 'practice', practice: a1, part },
    { scope: 'document', practice: a1 },
    { scope: 'patient' },
    { scope: 'firm', reason: '' },
    { scope: 'firm', reason: ' \n' },
    { scope: 'firm', reason: 'x'.repeat(501) },
    { scope: 'firm', reason: 'a\0b' },
    { scope: 'firm', reason: '\ud800' },
    { scope: 'firm', reason: undefined },
  ]) {
    assert.equal((await call(input)).answer, 'invalid_input', JSON.stringify(input));
  }
  const some = { cleared_at: '2027-01-15T12:00:00Z', change_request_id: randomUUID() };
  for (const [constraint, more] of [
    ['done', {}],
    ['done', { scope_kind: 'practice', practice_id: a1 }],
    ['done', { scope_kind: 'document', part_id: randomUUID() }],
    ['legal_hold_scope', { practice_id: a1 }],
    ['legal_hold_scope', { part_id: part }],
    ['legal_hold_scope', { scope_kind: 'practice' }],
    ['legal_hold_scope', { scope_kind: 'practice', practice_id: a1, part_id: part }],
    ['legal_hold_scope', { scope_kind: 'document' }],
    ['legal_hold_scope', { scope_kind: 'document', practice_id: a1, part_id: part }],
    ['legal_hold_scope_kind', { scope_kind: 'patient' }],
    ['legal_hold_reason', { reason: '' }],
    ['legal_hold_reason', { reason: 'x'.repeat(501) }],
    ['legal_hold_state', { state: 'made_up' }],
    ['legal_hold_cleared', { state: 'cleared', change_request_id: randomUUID() }],
    ['legal_hold_cleared', some],
    ['legal_hold_practice', { scope_kind: 'practice', practice_id: b1 }],
    ['legal_hold_copied_from', { copied_from_id: randomUUID() }],
    ['legal_hold_set_by', { set_by: readers.counterpart.account }],
  ] as [string, Written][]) {
    // The keys of other rows are asked at the end of the statement.
    assert.equal(byOwner(holdOf(more)), constraint, JSON.stringify(more));
  }
  const input = { scope: 'document', practice: a1, part, reason: 'x'.repeat(500) };
  const both = [await held(input), await held(input)];
  assert.deepEqual(idsOf(await listed()), both.reverse());
  assert.deepEqual(await counted(), [0, 1]);
});

test('hold.set: the event names the hold and what it is on, and no event and no line of the log tells the reason [FR-P4-105, SR-P4-043]', async () => {
  const [part, hidden] = [ended(), desk.placed({ kind: 'insurer_contract' })];
  const key = randomUUID();
  const input = { scope: 'document', practice: a1, part };
  const set = await call(input, 'reviewer', key);
  const hold = String(set.output?.hold);
  assert.deepEqual(await call(input, 'reviewer', key), {
    answer: 'ok',
    replayed: true,
    made: { hold },
  });
  assert.equal(holds().length, 1);
  const [ofPractice, ofFirm] = [
    await held({ scope: 'practice', practice: a2 }),
    await held({ scope: 'firm' }),
  ];
  await call({ scope: 'document', practice: a1, part: hidden });
  assert.equal((await listed()).length, 3);
  assert.equal((await listed('leader', { practice: a1 })).length, 2);
  const done = { action: 'hold.set', outcome: 'done', type: 'legal_hold' };
  const list = { action: 'hold.listed', outcome: 'done', type: null, record: null };
  assert.deepEqual(desk.events(), [
    { ...done, practice: a1, record: hold, detail: { scope: 'document', part } },
    { ...done, type: 'part', practice: a1, record: part, detail: { replay: true } },
    { ...done, practice: a2, record: ofPractice, detail: { scope: 'practice', practice: a2 } },
    { ...done, practice: null, record: ofFirm, detail: { scope: 'firm' } },
    { ...done, outcome: 'refused', type: 'part', practice: a1, record: hidden, detail: null },
    { ...list, practice: null, detail: { parts: [part] } },
    { ...list, practice: a1, detail: { practice: a1, parts: [part] } },
  ]);
  const trail = JSON.stringify(desk.asked('SELECT * FROM audit.event')) + desk.lines.join('\n');
  assert.ok(trail.includes('hold.set') && desk.lines.length > 0);
  for (const word of reason.split(' ').slice(2)) assert.ok(!trail.includes(word), word);
});

test('hold.list: the holds that the caller may see, by practice and page by page [FR-P4-105, FR-P4-131]', async () => {
  const [note, beside, contract] = [
    ended(),
    ended({ practice: a2 }),
    desk.placed({ kind: 'insurer_contract' }),
  ];
  const firm = await held({ scope: 'firm' });
  const [first, second] = [
    await held({ scope: 'practice', practice: a1 }),
    await held({ scope: 'practice', practice: a2 }),
  ];
  const [onNote, onBeside] = [
    await held({ scope: 'document', practice: a1, part: note }),
    await held({ scope: 'document', practice: a2, part: beside }),
  ];
  const onContract = server.sql(
    name,
    `${holdOf({ scope_kind: 'document', part_id: contract })} RETURNING id`,
  );
  // One on a document that is not there is of nobody's.
  server.sql(name, holdOf({ scope_kind: 'document', part_id: nowhere }));
  server.sql(
    name,
    holdOf({
      state: 'cleared',
      cleared_at: '2027-01-15T12:00:00Z',
      change_request_id: randomUUID(),
    }),
  );
  const all = [onContract, onBeside, onNote, second, first, firm];
  assert.deepEqual(idsOf(await listed()), all);
  const ofFirst = [onContract, onNote, first, firm];
  assert.deepEqual(idsOf(await listed('reviewer', { practice: a1 })), ofFirst);
  assert.deepEqual(idsOf(await listed('reviewer', { practice: a2 })), [onBeside, second, firm]);
  // Who may clear a hold finds it, also on a document that they may not open, that is of a kind
  // closed to them or that is removed since. Of the document they learn its identifier alone.
  assert.deepEqual(idsOf(await listed('holder')), all);
  assert.deepEqual(idsOf(await listed('warden')), all);
  assert.deepEqual(idsOf(await listed('leader', { practice: a1 })), ofFirst);
  server.sql(name, `UPDATE files.part SET state = 'removed' WHERE id = '${note}'`);
  assert.deepEqual(idsOf(await listed('reviewer', { practice: a1 })), ofFirst);
  assert.deepEqual(idsOf(await listed('leader', { practice: a1 })), ofFirst);
  const [shown] = await listed('holder');
  assert.deepEqual(Object.keys(shown ?? {}).sort(), [
    'copied_from',
    'hold',
    'part',
    'practice',
    'reason',
    'scope',
    'set_at',
    'set_by',
  ]);
  assert.deepEqual(idsOf(await listed('counterpart')), []);
  assert.deepEqual(idsOf(await listed('reviewer', { limit: 2 })), [onContract, onBeside]);
  assert.deepEqual(idsOf(await listed('reviewer', { limit: 2, after: onNote })), [second, first]);
  assert.deepEqual(await desk.call('leader', 'hold.list', { limit: 9 }), no('not_found'));
  assert.deepEqual(
    await desk.call('leader', 'hold.list', { limit: 9, practice: a2 }),
    no('not_found'),
  );
  for (const who of ['manager', 'archivist'] as const) {
    assert.deepEqual(await desk.call(who, 'hold.list', { limit: 9 }), no('refused'), who);
  }
  // The function itself asks how far the permission reaches, and for nothing beside it.
  const ask = 'SELECT count(*) FROM files.holds_of(NULL, NULL, 10)';
  const may = { permissions: ['file.hold.manage'] };
  const login = 'rcm_application';
  for (const practices of [[], [a1]]) {
    assert.equal(desk.under(login, { ...may, practices }, ask), '6');
  }
  for (const stated of [
    { permissions: ['file.view'] },
    { ...may, kind: 'portal' },
    { ...may, kind: 'job' },
    { ...may, firm: firmB, all: true },
  ]) {
    assert.equal(desk.under(login, stated, ask), '0', JSON.stringify(stated));
  }
  for (const limit of ['0', '201', 'NULL']) {
    assert.throws(
      () => desk.under(login, may, `SELECT * FROM files.holds_of(NULL, NULL, ${limit})`),
      /1 to 200 holds/,
    );
  }
});

test('hold.set: the function takes a person who may, in a practice of the scope [FR-P4-105, SR-P4-029]', () => {
  const ask = (practice: string): string =>
    `SELECT files.hold_set('practice', '${practice}', NULL, 'invented') IS NOT NULL`;
  const may = { permissions: ['file.hold.manage'] };
  const login = 'rcm_application';
  assert.equal(desk.under(login, may, ask(a1)), 't');
  // The mark of the firm reaches each practice of it, assigned or not, and none of another firm.
  assert.equal(desk.under(login, { ...may, practices: [] }, ask(a2)), 't');
  assert.throws(() => desk.under(login, may, ask(b1)), /legal_hold_practice/);
  const assigned = { ...may, marks: ['assigned'] };
  assert.equal(desk.under(login, assigned, ask(a1)), 't');
  assert.throws(() => desk.under(login, assigned, ask(a2)), /ERROR: {2}not_found/);
  for (const stated of [
    { ...may, kind: 'portal' },
    { ...may, kind: 'job' },
  ]) {
    assert.throws(() => desk.under(login, stated, ask(a1)), /a hold is set by a person who may/);
  }
  const other = { permissions: ['file.retention.manage', 'file.view'] };
  assert.throws(() => desk.under(login, other, ask(a1)), /ERROR: {2}not_found/);
});

test('hold.set: whoever may for the whole firm sets and lists a hold on a practice that is not assigned to them [FR-P4-105, FR-P2-061]', async () => {
  const hold = await held({ scope: 'practice', practice: a1 }, 'warden');
  assert.deepEqual(idsOf(await listed('warden')), [hold]);
  assert.deepEqual(idsOf(await listed('warden', { practice: a1 })), [hold]);
  assert.deepEqual(await call({ scope: 'practice', practice: b1 }, 'warden'), no('not_found'));
  // The trail takes no practice that is not assigned as that of an event: the detail names it.
  const events = desk.events().map(({ action, outcome, practice, detail }) => {
    return { action, outcome, practice, detail };
  });
  const listing = { action: 'hold.listed', outcome: 'done', practice: null };
  assert.deepEqual(events, [
    {
      action: 'hold.set',
      outcome: 'done',
      practice: null,
      detail: { scope: 'practice', practice: a1 },
    },
    { ...listing, detail: { parts: [] } },
    { ...listing, detail: { practice: a1, parts: [] } },
    { action: 'hold.set', outcome: 'refused', practice: null, detail: null },
  ]);
  // The leader works for the first practice alone, and reaches the second in no way.
  const other = await held({ scope: 'practice', practice: a2 }, 'warden');
  assert.deepEqual(await call({ scope: 'practice', practice: a2 }, 'leader'), no('not_found'));
  assert.deepEqual(idsOf(await listed('leader', { practice: a1 })), [hold]);
  assert.deepEqual(idsOf(await listed('warden')), [other, hold]);
});

test('hold.set: a firm that is suspended sets and lists its holds [FR-P4-105]', async () => {
  const hold = await held({ scope: 'firm' }, 'paused');
  assert.deepEqual(idsOf(await listed('paused')), [hold]);
});

test('holds: a permission that reaches the assigned practices holds and lists theirs alone, and any other mark nothing [FR-P4-105, FR-P2-061, SR-P2-057]', () => {
  const [note, manual] = [
    ended(),
    desk.placed({ practice: null, kind: 'insurer_reference_document' }),
  ];
  server.sql(
    name,
    `${holdOf()}; ${holdOf({ scope_kind: 'practice', practice_id: a1 })};
     ${holdOf({ scope_kind: 'practice', practice_id: a2 })}`,
  );
  const set = (scope: string, practice: string | null, part: string | null): string =>
    `SELECT files.hold_set('${scope}', ${practice === null ? 'NULL' : `'${practice}'`},
                           ${part === null ? 'NULL' : `'${part}'`}, 'invented') IS NOT NULL`;
  const list = (practice: string | null): string =>
    `SELECT count(*) FROM files.holds_of(${practice === null ? 'NULL' : `'${practice}'`}, NULL, 10)`;
  const permissions = ['file.hold.manage', 'file.view', 'playbook.view'];
  const login = 'rcm_application';
  const refusal = /ERROR: {2}not_found/;
  // Whether every practice is in the scope or one: the firm as a whole is never reached.
  for (const all of [false, true]) {
    const assigned = { all, permissions, marks: ['assigned', 'firm', 'firm'] };
    assert.equal(desk.under(login, assigned, set('practice', a1, null)), 't');
    assert.equal(desk.under(login, assigned, set('document', a1, note)), 't');
    assert.throws(() => desk.under(login, assigned, set('firm', null, null)), refusal);
    assert.throws(() => desk.under(login, assigned, set('document', null, manual)), refusal);
    // Without a practice those of the practices alone, and with one that of the firm, which covers it.
    assert.equal(desk.under(login, assigned, list(null)), all ? '2' : '1');
    assert.equal(desk.under(login, assigned, list(a1)), '2');
    assert.equal(desk.under(login, assigned, list(a2)), all ? '2' : '0');
  }
  for (const mark of ['team', 'own']) {
    const stated = { all: true, permissions, marks: [mark, 'firm', 'firm'] };
    assert.throws(() => desk.under(login, stated, set('practice', a1, null)), refusal, mark);
    assert.equal(desk.under(login, stated, list(a1)), '0', mark);
  }
});

test('hold.set: a practice that is archived takes a hold, which outlives the work [FR-P4-105]', async () => {
  ended({ practice: a2 });
  server.sql(name, `UPDATE identity.practice SET state = 'archived' WHERE id = '${a2}'`);
  try {
    await held({ scope: 'practice', practice: a2 });
    assert.deepEqual(await counted(), [0, 1]);
  } finally {
    server.sql(name, `UPDATE identity.practice SET state = 'active' WHERE id = '${a2}'`);
  }
});

test('hold.set: a hold waits for an act that holds the key of its firm or practice, and then reads the document again [FR-P4-105, ADR-055]', async () => {
  /** The two keys of a place, written here by hand: the last eight bytes of its uuid. */
  const keyOf = (place: string): string => {
    const hex = place.replaceAll('-', '');
    return `${String(parseInt(hex.slice(16, 24), 16))} ${String(parseInt(hex.slice(24), 16))}`;
  };
  const manual = desk.placed({ practice: null, kind: 'insurer_reference_document' });
  server.sql(
    name,
    `INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
     SELECT r.id, p.id, 'firm', false FROM identity.role r, identity.permission p
      WHERE r.code = 'reviewer' AND p.name = 'playbook.view'`,
  );
  // A split as far as its document goes: with the rights of the owner of files.
  asOwner('divided(uuid)', `UPDATE files.part SET state = 'replaced_by_split' WHERE id = $1`);
  /** Sets a hold while another act holds the key of a place and splits a document. */
  const whileHeld = async (place: string, input: Row, split?: string): Promise<Answer> => {
    let hold: Promise<Answer> | undefined;
    const action = 'hold.set';
    const first = await desk.db.act(readerToken('reviewer'), { action }, async (tx) => {
      const [scope, practice] = place === firmA ? ['firm', null] : ['practice', place];
      await tx.query('SELECT files.hold_set($1, $2, NULL, $3)', [scope, practice, 'invented']);
      const keys = `SELECT string_agg(classid || ' ' || objid || ' ' || objsubid, ',') FROM pg_locks
                     WHERE locktype = 'advisory'`;
      assert.equal(server.sql(name, keys), `${keyOf(place)} 2`);
      if (split !== undefined) await tx.query('SELECT sample.divided($1)', [split]);
      await tx.audit({});
      hold = call(input);
      await somebodyWaits(tx);
    });
    assert.ok(first.opened);
    return hold ?? assert.fail('no hold');
  };
  const part = ended();
  const document = { scope: 'document', practice: a1, part };
  for (const [place, input] of [
    [firmA, { scope: 'firm' }],
    [firmA, { scope: 'document', part: manual }],
    [a2, { scope: 'practice', practice: a2 }],
    [a1, document],
  ] as [string, Row][]) {
    assert.equal((await whileHeld(place, input)).answer, 'ok', JSON.stringify(input));
  }
  // What was split meanwhile is not there any more: its new parts are.
  assert.deepEqual(await whileHeld(a1, document, part), no('not_found'));
  // Five that held the key, and four that waited.
  assert.equal(holds().length, 9);
});

test('holds_copy: a split waits for a hold that is being set on its document, and copies it [FR-P4-105, ADR-055]', async () => {
  const [part, fresh] = [ended(), ended()];
  // A split as its function calls the copying: with the rights of the owner of files.
  asOwner('split(uuid, uuid[])', 'SELECT files.holds_copy($1, $2)');
  const action = 'hold.set';
  let copying: Promise<unknown> | undefined;
  const answer = await desk.db.act(readerToken('reviewer'), { action }, async (tx) => {
    await tx.query(`SELECT files.hold_set('document', $1, $2, 'invented')`, [a1, part]);
    await tx.audit({});
    copying = desk.db.inScope(readerToken('manager'), (other) =>
      other.query('SELECT sample.split($1, $2)', [part, [fresh]]),
    );
    await somebodyWaits(tx);
  });
  assert.ok(answer.opened);
  await copying;
  assert.deepEqual(
    holds().map(({ part: on }) => on),
    [part, fresh],
  );
});

test('hold_guard: no row is cleared without a request, but a copy whose original is, and none is deleted or changes what it covers [FR-P4-106, MU-P4-17]', () => {
  const [hold, copy] = [randomUUID(), randomUUID()];
  const [part, other] = [ended(), ended()];
  server.sql(
    name,
    `${holdOf({ id: hold, scope_kind: 'document', part_id: part })};
     ${holdOf({ id: copy, scope_kind: 'document', part_id: other, copied_from_id: hold })}`,
  );
  const set = (id: string, what: string): string =>
    `UPDATE files.legal_hold SET ${what} WHERE id = '${id}'`;
  const cleared = `state = 'cleared', cleared_at = now()`;
  const byRequest = `${cleared}, change_request_id = '${randomUUID()}'`;
  assert.equal(byOwner(set(hold, cleared)), 'hold_two_people');
  assert.equal(byOwner(set(copy, cleared)), 'hold_two_people');
  assert.equal(byOwner(set(hold, byRequest)), 'done');
  assert.equal(byOwner(`${set(hold, byRequest)}; ${set(copy, cleared)}`), 'done');
  const from = { state: 'cleared', cleared_at: '2027-01-15T12:00:00Z' };
  assert.equal(byOwner(holdOf(from)), 'hold_two_people');
  assert.equal(
    byOwner(holdOf({ ...from, scope_kind: 'document', part_id: other, copied_from_id: hold })),
    'hold_two_people',
  );
  for (const what of [
    `part_id = '${part}'`,
    `scope_kind = 'practice', part_id = NULL, practice_id = '${a1}'`,
    'copied_from_id = NULL',
    `set_by = '${readers.holder.account}'`,
    'set_at = now()',
    `firm_id = '${firmB}'`,
  ]) {
    assert.equal(byOwner(set(copy, what)), 'hold_kept', what);
    assert.equal(byOwner(set(copy, `${what}, ${byRequest}`)), 'hold_kept', what);
  }
  for (const id of [hold, copy]) {
    const gone = `DELETE FROM files.legal_hold WHERE id = '${id}'`;
    assert.equal(byOwner(gone), 'hold_kept');
    assert.equal(byOwner(`${set(hold, byRequest)}; ${gone}`), 'hold_kept');
  }
  // The reason goes when what it names is erased.
  assert.equal(byOwner(set(hold, 'reason = NULL')), 'done');
});

test('rights: no login holds a right on the periods and the holds, and none runs the copying [SR-P4-029]', () => {
  for (const table of ['files.retention_rule', 'files.legal_hold']) {
    for (const role of ['rcm_application', 'rcm_emergency', 'rcm_job_normal', 'rcm_queue']) {
      for (const statement of [
        `SELECT FROM ${table}`,
        `INSERT INTO ${table} (firm_id) VALUES ('${firmA}')`,
        `UPDATE ${table} SET firm_id = firm_id`,
        `DELETE FROM ${table}`,
      ]) {
        assert.throws(
          () => server.sql(name, `SET ROLE ${role}; ${statement}`),
          /permission denied for (?:table|schema)/,
          `${role}: ${statement}`,
        );
      }
    }
  }
  for (const ask of [`files.holds_copy('${nowhere}', '{}')`, `files.hold_lock('${nowhere}')`]) {
    assert.throws(
      () => desk.under('rcm_application', { permissions: ['file.hold.manage'] }, `SELECT ${ask}`),
      /permission denied for function/,
    );
  }
});
