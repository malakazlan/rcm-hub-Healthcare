import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { documentKinds } from '@rcm/catalogue';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import { openDesk, somebodyWaits, type Answer, type Desk, type Row } from './test-support/desk.ts';
import { readers, readerToken, type Reader } from './test-support/documents.ts';
import { newFile, partOf, takenStep } from './test-support/stages.ts';
import { a2, firmA, firmB } from './test-support/uploads.ts';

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

type Written = Record<string, string | number | null>;
const no = (answer: string) => ({ answer });
const lengthened = (
  years: number,
  { who = 'archivist', kind = 'clinical_note' }: { who?: Reader; kind?: string } = {},
): Promise<Answer> => desk.call(who, 'retention.lengthen', { kind, years });
const longer = (version: number, was: number) => ({ answer: 'ok', output: { version, was } });
const periods = async (who: Reader = 'archivist', input: Row = {}): Promise<Row[]> => {
  const { output } = await desk.call(who, 'retention.list', input);
  assert.ok(output, 'no list');
  return output.periods as Row[];
};
const due = async (who: Reader = 'archivist'): Promise<Row[]> => {
  const { output } = await desk.call(who, 'retention.due', {});
  return output?.kinds as Row[];
};
/** What is due and held of each kind that has any. */
const counted = async (who?: Reader): Promise<Record<string, unknown[]>> =>
  Object.fromEntries(
    (await due(who))
      .filter(({ due: ended, held }) => ended !== 0 || held !== 0)
      .map(({ kind, due: ended, held }) => [String(kind), [ended, held]]),
  );
const versions = (firm = firmA): Row[] =>
  desk.asked(
    `SELECT document_kind, version_number AS version, years, previous_years AS previous, changed_by,
            change_request_id AS request, in_force_from IS NOT NULL AS has_begun, state
       FROM files.retention_rule WHERE firm_id = '${firm}' ORDER BY document_kind, version_number`,
  );
/** What the owner of the functions is refused with when it writes by itself, or `done`. */
function byOwner(sql: string): string {
  try {
    server.sql(
      name,
      `BEGIN; SET LOCAL ROLE rcm_owner_files; ${sql}; SET CONSTRAINTS ALL IMMEDIATE; ROLLBACK;`,
    );
    return 'done';
  } catch (error) {
    const said = String(error);
    return /constraint "(\w+)"/.exec(said)?.[1] ?? /ERROR:\s+(.*)/.exec(said)?.[1] ?? said;
  }
}
const ruleOf = (more: Written = {}): string => {
  const row: Written = {
    firm_id: firmA,
    document_kind: 'clinical_note',
    years: 9,
    version_number: 1,
    in_force_from: '2027-01-15T12:00:00Z',
    state: 'in_force',
    ...more,
  };
  const values = Object.values(row).map((value) =>
    value === null ? 'NULL' : `'${String(value)}'`,
  );
  return `INSERT INTO files.retention_rule (${Object.keys(row).join(', ')}) VALUES (${values.join(', ')})`;
};

test('retention: with no row every kind answers 7; a lengthened kind answers its years; 0 and 11 are invalid [FR-P4-024]', async () => {
  assert.deepEqual(
    await periods(),
    documentKinds.map((kind) => ({ kind, years: 7, confirmed: false })),
  );
  assert.deepEqual(await lengthened(9), longer(1, 7));
  assert.deepEqual(
    await periods(),
    documentKinds.map((kind) => ({
      kind,
      years: kind === 'clinical_note' ? 9 : 7,
      confirmed: false,
    })),
  );
  assert.deepEqual(await periods('archivist', { kind: 'clinical_note' }), [
    { kind: 'clinical_note', years: 9, confirmed: false },
  ]);
  // The period of one firm is none of another.
  assert.equal((await periods('counterpart', { kind: 'clinical_note' }))[0]?.years, 7);

  for (const years of [0, 11, 7.5]) {
    assert.deepEqual(await lengthened(years), { answer: 'invalid_input', fields: ['years'] });
  }
  assert.equal((await lengthened(8, { kind: 'cheque' })).answer, 'invalid_input');
  const request = { change_request_id: randomUUID() };
  assert.equal(byOwner(ruleOf({ years: 0, ...request })), 'retention_rule_years');
  assert.equal(byOwner(ruleOf({ years: 11, ...request })), 'retention_rule_years');
  assert.equal(byOwner(ruleOf({ document_kind: 'other', years: 1, ...request })), 'done');
  assert.equal(byOwner(ruleOf({ document_kind: 'other', years: 10 })), 'done');
  assert.equal(byOwner(ruleOf({ document_kind: 'cheque' })), 'retention_rule_document_kind');
});

test('retention.lengthen: 7 → 9 in force at once; a part due tomorrow under 7 is not due under 9; 9 → 8 is refused (shortening waits for module 16) [FR-P4-104]', async () => {
  const kind = 'clinical_note';
  desk.placed({ kind, start: desk.back(7) });
  const tomorrow = desk.placed({ kind, start: desk.back(7, -1) });
  // One is due today, and the other the day after.
  assert.deepEqual(await counted(), { [kind]: [1, 0] });
  const nextDay = `UPDATE files.part SET retention_start = retention_start - 1 WHERE id = '${tomorrow}'`;
  server.sql(name, nextDay);
  assert.deepEqual(await counted(), { [kind]: [2, 0] });

  assert.deepEqual(await lengthened(9), longer(1, 7));
  assert.deepEqual(await counted(), {});
  for (const years of [8, 9, 7, 1]) assert.deepEqual(await lengthened(years), no('conflict'));
  assert.deepEqual(await lengthened(10), longer(2, 9));
  assert.deepEqual(await lengthened(10), no('conflict'));
  // The trail calls each a refusal, and no failure of ours.
  const refused = { action: 'retention.changed', outcome: 'refused' };
  const done = { action: 'retention.changed', outcome: 'done' };
  assert.deepEqual(
    desk.events().map(({ action, outcome }) => ({ action, outcome })),
    [done, refused, refused, refused, refused, done, refused],
  );
  const same = {
    document_kind: kind,
    changed_by: readers.archivist.account,
    request: null,
    has_begun: true,
  };
  assert.deepEqual(versions(), [
    { ...same, version: 1, years: 9, previous: 7, state: 'replaced' },
    { ...same, version: 2, years: 10, previous: 9, state: 'in_force' },
  ]);
  // Every kind has its own versions.
  assert.deepEqual(await lengthened(8, { kind: 'other' }), longer(1, 7));
  // A period that is as long is not a longer one, where the product ships it too.
  assert.deepEqual(await lengthened(7, { kind: 'spreadsheet' }), no('conflict'));
  assert.equal(versions().length, 3);
});

test('retention.lengthen: the event tells the kind and the years, the same call again changes nothing, and no other permission does it [FR-P4-104, SR-P4-043]', async () => {
  const key = randomUUID();
  const input = { kind: 'clinical_note', years: 9 };
  assert.deepEqual(await desk.call('archivist', 'retention.lengthen', input, key), longer(1, 7));
  assert.deepEqual(await desk.call('archivist', 'retention.lengthen', input, key), {
    answer: 'ok',
    replayed: true,
    made: { version: 1, was: 7 },
  });
  assert.equal(versions().length, 1);
  const same = {
    action: 'retention.changed',
    outcome: 'done',
    practice: null,
    type: null,
    record: null,
  };
  assert.deepEqual(desk.events(), [
    { ...same, detail: { kind: 'clinical_note', years: 9, was: 7, lengthened: true } },
    { ...same, detail: { replay: true } },
  ]);
  for (const who of ['reviewer', 'leader', 'administrator'] as const) {
    assert.deepEqual(await lengthened(10, { who }), no('refused'), who);
    assert.deepEqual(await desk.call(who, 'retention.list', {}), no('refused'), who);
  }
  // The archivist of another firm changes the period of their own.
  assert.deepEqual(await lengthened(8, { who: 'counterpart' }), longer(1, 7));
  assert.equal(versions(firmB).length, 1);
  assert.equal(versions()[0]?.years, 9);
});

test('retention.lengthen: a confirmed period stays confirmed when it is made longer [FR-P4-107]', async () => {
  const request = randomUUID();
  server.sql(name, ruleOf({ years: 5, change_request_id: request }));
  assert.deepEqual(await periods('archivist', { kind: 'clinical_note' }), [
    { kind: 'clinical_note', years: 5, confirmed: true },
  ]);
  assert.deepEqual(await lengthened(6), longer(2, 5));
  assert.deepEqual(
    versions().map(({ years, request: by, state }) => [years, by, state]),
    [
      [5, request, 'replaced'],
      [6, request, 'in_force'],
    ],
  );
  // The request agreed to the longer one, and to no shorter one after it.
  for (const years of [5, 1]) assert.deepEqual(await lengthened(years), no('conflict'));
  const { output } = await desk.call('archivist', 'retention.list', { kind: 'clinical_note' });
  const [first, second, ...more] = output?.versions as Row[];
  assert.deepEqual(more, []);
  assert.match(String(second?.in_force_from), /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(first, {
    kind: 'clinical_note',
    version: 1,
    years: 5,
    previous_years: null,
    changed_by: null,
    in_force_from: '2027-01-15T12:00:00.000Z',
    state: 'replaced',
    confirmed: true,
  });
  assert.deepEqual(
    { ...second, in_force_from: null },
    {
      kind: 'clinical_note',
      version: 2,
      years: 6,
      previous_years: 5,
      changed_by: readers.archivist.account,
      in_force_from: null,
      state: 'in_force',
      confirmed: true,
    },
  );
  assert.equal((await due()).find(({ kind }) => kind === 'clinical_note')?.confirmed, true);
});

test('retention.lengthen: of two at the same moment one is told conflict, and no period gets shorter [FR-P4-104]', async () => {
  // Of a kind that has no version yet, and of one that has.
  for (const [first, second] of [
    [8, 9],
    [10, 9],
  ] as const) {
    let other: Promise<Answer> | undefined;
    const action = 'retention.changed';
    const answer = await desk.db.act(readerToken('archivist'), { action }, async (tx) => {
      await tx.query(`SELECT files.retention_lengthen('clinical_note', $1)`, [first]);
      await tx.audit({});
      other = lengthened(second);
      await somebodyWaits(tx);
    });
    assert.ok(answer.opened);
    assert.deepEqual(await other, no('conflict'));
    assert.equal((await periods('archivist', { kind: 'clinical_note' }))[0]?.years, first);
  }
  assert.deepEqual(
    versions().map(({ version, years, previous, state }) => [version, years, previous, state]),
    [
      [1, 8, 7, 'replaced'],
      [2, 10, 8, 'in_force'],
    ],
  );
  // The one that came too late is a refusal in the trail, and no failure of ours.
  assert.deepEqual(
    desk.events().map(({ outcome }) => outcome),
    ['done', 'refused', 'done', 'refused'],
  );
});

test('retention.lengthen: a firm that is suspended reads its periods and what is due, and changes no period [FR-P4-104, FR-P4-107]', async () => {
  assert.equal((await periods('paused')).length, documentKinds.length);
  assert.equal((await due('paused')).length, documentKinds.length);
  assert.deepEqual(await lengthened(9, { who: 'paused' }), no('firm_state'));
});

test('retention_guard: no version is shorter than the one before without a request, whoever writes it, and none changes what it says [FR-P4-104, MU-P4-17]', () => {
  const request = { change_request_id: randomUUID() };
  const set = (what: string, version: number): string =>
    `UPDATE files.retention_rule SET ${what} WHERE firm_id = '${firmA}' AND version_number = ${String(version)}`;
  // The first is not shorter than what the product ships, and none than what it says it replaces.
  assert.equal(byOwner(ruleOf({ years: 6 })), 'retention_two_people');
  assert.equal(byOwner(ruleOf({ years: 6, ...request })), 'done');
  assert.equal(byOwner(ruleOf({ years: 8, previous_years: 9 })), 'retention_two_people');
  assert.equal(
    byOwner(ruleOf({ years: 8, previous_years: 9, state: 'waiting', in_force_from: null })),
    'retention_two_people',
  );
  assert.equal(byOwner(ruleOf({ years: 8, previous_years: 9, ...request })), 'done');

  server.sql(
    name,
    `${ruleOf({ years: 8, state: 'replaced' })}; ${ruleOf({ years: 9, version_number: 2, previous_years: 8 })}`,
  );
  const replaced = set(`state = 'replaced'`, 2);
  // What it says of the one before is not believed: that one is read.
  const third = { version_number: 3, previous_years: 1, years: 8 };
  assert.equal(byOwner(`${replaced}; ${ruleOf(third)}`), 'retention_two_people');
  assert.equal(byOwner(`${replaced}; ${ruleOf({ ...third, ...request })}`), 'done');
  assert.equal(byOwner(`${replaced}; ${ruleOf({ ...third, years: 9 })}`), 'done');
  for (const what of [
    'years = 1',
    'years = 10',
    'previous_years = 1',
    `document_kind = 'other'`,
    'version_number = 4',
    `firm_id = '${firmB}'`,
  ]) {
    assert.equal(byOwner(set(what, 2)), 'retention_kept', what);
    const named = `${what}, change_request_id = '${randomUUID()}'`;
    assert.equal(byOwner(set(named, 2)), 'retention_kept', named);
  }
  // The confirmation is a request that is named, and changes nothing else.
  assert.equal(byOwner(set(`change_request_id = '${randomUUID()}'`, 2)), 'done');
  assert.equal(byOwner(ruleOf({ version_number: 3 })), 'retention_rule_in_force_once');
  assert.equal(
    byOwner(ruleOf({ version_number: 2, state: 'waiting', in_force_from: null })),
    'retention_rule_version_once',
  );
  assert.equal(
    byOwner(ruleOf({ in_force_from: null, document_kind: 'other' })),
    'retention_rule_in_force',
  );
  assert.equal(
    byOwner(ruleOf({ state: 'cancelled', document_kind: 'other' })),
    'retention_rule_cancelled',
  );
  assert.equal(
    byOwner(ruleOf({ state: 'made_up', document_kind: 'other' })),
    'retention_rule_state',
  );
  assert.equal(
    byOwner(ruleOf({ document_kind: 'other', changed_by: readers.counterpart.account })),
    'retention_rule_changed_by',
  );
});

test('retention_guard: a period in force ends only when another takes its place, and no version is deleted [FR-P4-104, MU-P4-17]', () => {
  const cancelled = `state = 'cancelled', cancelled_by = '${readers.archivist.account}', cancelled_at = now()`;
  const set = (what: string, version: number): string =>
    `UPDATE files.retention_rule SET ${what}, change_request_id = '${randomUUID()}'
      WHERE firm_id = '${firmA}' AND version_number = ${String(version)}`;
  server.sql(
    name,
    `${ruleOf({ years: 8, state: 'replaced' })};
     ${ruleOf({ version_number: 2 })};
     ${ruleOf({ version_number: 3, years: 10, state: 'waiting', in_force_from: null })};
     ${ruleOf({ version_number: 4, state: 'cancelled', in_force_from: null, cancelled_by: readers.archivist.account, cancelled_at: '2027-01-15T12:00:00Z' })}`,
  );
  const before = versions();
  // Only one that waits is cancelled, and nothing comes back.
  assert.equal(byOwner(set(cancelled, 3)), 'done');
  const inForce = `state = 'in_force', in_force_from = now(), cancelled_by = NULL, cancelled_at = NULL`;
  for (const [what, version] of [
    [cancelled, 1],
    [cancelled, 2],
    [`state = 'waiting'`, 2],
    [`state = 'replaced', in_force_from = now()`, 3],
    [inForce, 1],
    [inForce, 4],
  ] as const) {
    assert.equal(byOwner(set(what, version)), 'retention_kept', `${String(version)}: ${what}`);
  }
  // The one in force is replaced in the transaction that puts another there, in either order of
  // looking: it is asked at the end.
  const replaced = set(`state = 'replaced'`, 2);
  assert.equal(byOwner(replaced), 'retention_in_force');
  assert.equal(byOwner(`${replaced}; ${ruleOf({ document_kind: 'other' })}`), 'retention_in_force');
  assert.equal(byOwner(`${replaced}; ${set(inForce, 3)}`), 'done');
  assert.equal(byOwner(`${replaced}; ${ruleOf({ version_number: 5, years: 9 })}`), 'done');
  assert.throws(
    () => server.sql(name, `BEGIN; SET LOCAL ROLE rcm_owner_files; ${replaced}; COMMIT;`),
    /retention_in_force/,
  );
  for (const version of [1, 2, 3, 4]) {
    const gone = `DELETE FROM files.retention_rule WHERE version_number = ${String(version)}`;
    assert.equal(byOwner(gone), 'retention_kept', String(version));
  }
  assert.deepEqual(versions(), before);
});

test('seal: retention_start equals the receipt date [FR-P4-101]', async () => {
  // Received at 23:30 of this day in UTC, when it was the same day in New York and not in Asia.
  const { file } = newFile(server, name, { state: 'checking' });
  const { step, token } = takenStep(server, name, file);
  const part = JSON.stringify([partOf(server, name, 1)]);
  await desk.jobs.inStep(step, token, async (tx) => ({
    value: await tx.query('SELECT files.check_seal($1, $2, $3)', [file, 'pdf', part]),
    end: 'finish',
  }));
  assert.deepEqual(desk.asked('SELECT retention_start FROM files.part'), [
    { retention_start: '2027-01-15' },
  ]);
});

test('retention.due: the answer says confirmed false for every kind (none is confirmed yet) [FR-P4-107]', async () => {
  assert.deepEqual(await desk.call('archivist', 'retention.due', {}), {
    answer: 'ok',
    output: {
      erasure_runs: false,
      kinds: [...documentKinds]
        .sort()
        .map((kind) => ({ kind, due: 0, held: 0, oldest_due: null, confirmed: false })),
    },
  });
  await lengthened(8);
  assert.ok((await due()).every(({ confirmed }) => confirmed === false));
});

test('retention.due: the documents whose period has ended, by kind and count, and nothing that says which [FR-P4-107, FR-P4-024, FR-P4-157]', async () => {
  const kind = 'clinical_note';
  const start = desk.back(8);
  for (const state of ['ready', 'needs_attention', 'failed', 'quarantined']) {
    desk.placed({ kind, state, start });
  }
  for (const state of ['removed', 'waiting', 'reading', 'being_erased', 'replaced_by_split']) {
    desk.placed({ kind, state, start });
  }
  assert.deepEqual(await counted(), { [kind]: [4, 0] });
  // One with no kind has the period of "other", one of the firm counts as well, and one whose
  // time does not run is never due.
  desk.placed({ start });
  desk.placed({ kind: 'other', practice: a2, start: desk.back(9) });
  desk.placed({ practice: null, kind: 'insurer_reference_document', start });
  desk.placed({ kind: 'spreadsheet', start: null });
  desk.placed({ kind: 'spreadsheet', start: desk.back(7, -1) });
  const all = { [kind]: [4, 0], other: [2, 0], insurer_reference_document: [1, 0] };
  assert.deepEqual(await counted(), all);
  const other = (await due()).find((one) => one.kind === 'other');
  assert.deepEqual(other, {
    kind: 'other',
    due: 2,
    held: 0,
    oldest_due: desk.asked(`SELECT ('${desk.back(9)}'::date + interval '7 years')::date AS day`)[0]
      ?.day,
    confirmed: false,
  });
  // A period of its own, longer than the shortest one of the firm.
  assert.deepEqual(await lengthened(10), longer(1, 7));
  assert.deepEqual(await counted(), { other: [2, 0], insurer_reference_document: [1, 0] });
  assert.deepEqual(await counted('counterpart'), {});
  const request = randomUUID();
  server.sql(name, ruleOf({ document_kind: 'spreadsheet', years: 1, change_request_id: request }));
  assert.deepEqual((await counted()).spreadsheet, [1, 0]);
  assert.deepEqual(
    desk.events().filter(({ action }) => action !== 'retention.changed'),
    [],
  );
});

test('retention.due: who may set the periods sees it, and so does one who may set holds alone [FR-P4-107, SR-P2-057]', async () => {
  desk.placed({ kind: 'clinical_note', start: desk.back(8) });
  for (const who of ['archivist', 'reviewer', 'holder'] as const) {
    assert.deepEqual(await counted(who), { clinical_note: [1, 0] }, who);
  }
  assert.deepEqual(await desk.call('manager', 'retention.due', {}), no('refused'));
  // One who may for the practices assigned is not told of the firm as a whole.
  assert.deepEqual(await desk.call('leader', 'retention.due', {}), no('not_found'));
});

test('retention: the functions answer the staff who may, of the firm of the scope alone [FR-P4-104, SR-P4-029, SR-P2-057]', () => {
  server.sql(name, ruleOf());
  desk.placed({ kind: 'other', start: desk.back(8) });
  const [manage, hold] = ['file.retention.manage', 'file.hold.manage'];
  const asks = {
    versions: 'SELECT count(*) FROM files.retention_versions(NULL)',
    due: 'SELECT coalesce(sum(due_count), 0) FROM files.erasure_due()',
  };
  const login = 'rcm_application';
  assert.equal(desk.under(login, { permissions: [manage] }, asks.versions), '1');
  assert.equal(desk.under(login, { permissions: [hold] }, asks.versions), '0');
  assert.equal(desk.under(login, { permissions: [manage] }, asks.due), '1');
  assert.equal(desk.under(login, { permissions: [hold] }, asks.due), '1');
  const longest = `SELECT was FROM files.retention_lengthen('other', 9)`;
  assert.equal(desk.under(login, { permissions: [manage] }, longest), '7');
  for (const stated of [
    { permissions: ['file.view'] },
    { permissions: [manage, hold], kind: 'portal' },
    { permissions: [manage, hold], kind: 'job' },
  ]) {
    for (const [of, ask] of Object.entries(asks))
      assert.equal(desk.under(login, stated, ask), '0', of);
    assert.throws(() => desk.under(login, stated, longest), /made longer by a person who may/);
  }
  // A period and the count of what is due are those of the whole firm.
  for (const mark of ['assigned', 'team', 'own']) {
    const stated = { all: true, permissions: [manage, hold], marks: [mark, mark] };
    for (const ask of Object.values(asks)) assert.equal(desk.under(login, stated, ask), '0', mark);
    assert.throws(() => desk.under(login, stated, longest), /made longer by a person who may/);
  }
  const elsewhere = { permissions: [manage], firm: firmB };
  for (const [of, ask] of Object.entries(asks))
    assert.equal(desk.under(login, elsewhere, ask), '0', of);

  const years = `SELECT files.retention_years('${firmA}', 'clinical_note')`;
  for (const kind of ['staff', 'job']) assert.equal(desk.under(login, { kind }, years), '9', kind);
  for (const stated of [{ kind: 'portal' }, { firm: firmB }]) {
    assert.throws(() => desk.under(login, stated, years), /that of the firm of the scope/);
  }
});
