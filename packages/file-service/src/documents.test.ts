import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import {
  catalogue,
  documentKinds,
  permissionOfReferenceDocument,
  permissionOfRestrictedKind,
  restrictedKindOf,
  rows,
  stepKindList,
  stepKindRows,
  stepKinds,
} from '@rcm/catalogue';
import { DatabaseError, openDatabase, type Database, type StepDatabase } from '@rcm/data';
import { dispatcher, unrecordedTo, type Dispatcher, type Result } from '@rcm/dispatcher';
import { createLogger } from '@rcm/logger';
import { directoryStore } from '@rcm/object-store';
import { startServer, until } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import { fileActions, fileOperations, placeNotKnown } from './index.ts';
import {
  documentsSql,
  newPart,
  readers,
  readerToken,
  type Reader,
  type WantedPart,
} from './test-support/documents.ts';
import { memoryKeys } from './test-support/memory-keys.ts';
import { memoryHashKeys, testQuarantine } from './test-support/quarantine.ts';
import { jobLogin, takenStep } from './test-support/stages.ts';
import { a1, a2, b1, firmA, firmB, people } from './test-support/uploads.ts';

const server = startServer();
const folder = mkdtempSync(join(tmpdir(), 'rcm-documents-'));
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
    connections: 2,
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
    `DELETE FROM files.classification_and_link; DELETE FROM files.part;
     DELETE FROM files.received_file_live_key; DELETE FROM queue.step;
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
/** Puts a document there and gives its identifier. */
const placed = (wanted: WantedPart = {}): string => {
  const { sql, receipt } = newPart(wanted);
  server.sql(name, sql);
  return server.sql(name, `SELECT id FROM files.part WHERE receipt_id = '${receipt}'`);
};
const partRow = (id: string): Row | undefined =>
  asked(`SELECT document_kind, restricted_kind, version FROM files.part WHERE id = '${id}'`)[0];
const kindRow = (id: string): Row | undefined =>
  asked(
    `SELECT firm_id, practice_id, subject, document_kind, none_found, confidence, decided_by,
            decided_at IS NOT NULL AS was_decided, change_request_id, state, version
       FROM files.classification_and_link WHERE part_id = '${id}'`,
  )[0];

type Answer = Result & { output?: Row };
const call = (
  who: Reader,
  operation: string,
  input: unknown,
  key = randomUUID(),
): Promise<Answer> =>
  dispatch({
    name: `document.${operation}`,
    caller: 'session',
    token: readerToken(who),
    input,
    key,
  }) as Promise<Answer>;
const opened = (who: Reader, part: string, practice: string | null = a1): Promise<Answer> =>
  call(who, 'open', { practice, part });
const listed = (who: Reader, more: Row = {}): Promise<Answer> =>
  call(who, 'list', { practice: a1, limit: 100, ...more });
const idsOf = ({ output }: Answer): unknown[] =>
  (output?.parts as Row[] | undefined)?.map(({ id }) => id) ?? assert.fail('no list');
const decided = (
  who: Reader,
  part: string,
  kind: string,
  decision: string,
  practice: string | null = a1,
): Promise<Answer> => call(who, 'kind.decide', { practice, part, kind, decision });
const no = (answer: string) => ({ answer });

/** The kind and the constraint of what the database refused with, or the value. */
async function told(work: Promise<unknown>): Promise<unknown> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof DatabaseError)) throw error;
    return [error.kind, error.constraint].filter((part) => part !== null).join(' ');
  }
}
/** A proposal in a step of a job of the first practice. */
const proposed = (part: string, kind: string | null, confidence: number | null = 0.5) =>
  told(
    (async () => {
      const { step, token } = takenStep(server, name, randomUUID());
      const answer = await jobs.inStep(step, token, async (tx) => ({
        value: await tx.query<Row>('SELECT * FROM files.kind_propose($1, $2, $3)', [
          part,
          kind,
          confidence,
        ]),
        end: 'finish',
      }));
      assert.ok('value' in answer, answer.answer);
      return answer.value;
    })(),
  );

const events = (): Row[] =>
  asked(
    `SELECT e.action, e.outcome, e.practice_id AS practice, e.record_type AS type, r.subject_id AS record, e.detail
       FROM audit.event e LEFT JOIN audit.identity_record r
         ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier ORDER BY e.id`,
  );

/** The scope of a person or of a step, written by a superuser, and a query as a role in it. */
interface Stated {
  kind?: string;
  all?: boolean;
  practices?: string[];
  permissions?: string[];
  /** The mark of each permission, in their order; the whole firm when left out. */
  marks?: string[];
  firm?: string;
}
const under = (
  role: string,
  {
    kind = 'staff',
    all = false,
    practices = [a1],
    permissions = [],
    marks = permissions.map(() => 'firm'),
    firm = firmA,
  }: Stated,
  sql: string,
): string =>
  server.sql(
    name,
    `BEGIN;
     DO $$ BEGIN PERFORM platform.scope_write('${firm}', '${people.biller.account}', '${kind}', 'person',
       ${String(all)}, '{${practices.join(',')}}', '{${permissions.join(',')}}', '{${marks.join(',')}}',
       ${['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL'}, 'file.check'); END $$;
     SET LOCAL ROLE ${role};
     ${sql};
     ROLLBACK;`,
  );

const permissions = ['file.view', 'feeschedule.view', 'coverage.answer.open', 'playbook.view'];

test('kinds: the lists of the database are those of the catalogue [FR-P4-013, FR-P4-130]', () => {
  const words = (text: string): string[] =>
    [...text.matchAll(/'([a-z_.]+)'/g)].map(([, word]) => word ?? '');
  for (const constraint of ['part_document_kind', 'classification_and_link_document_kind']) {
    const text = server.sql(
      name,
      `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = '${constraint}'`,
    );
    assert.deepEqual(words(text), [...documentKinds], constraint);
  }
  const permissionsOf = Object.entries(permissionOfRestrictedKind);
  const body = server.sql(
    name,
    `SELECT pg_get_functiondef('files.restricted_permission(text)'::regprocedure)`,
  );
  assert.deepEqual(
    [...new Set(words(body))].sort(),
    [...new Set(permissionsOf.flat())].sort(),
    body,
  );
  for (const kind of documentKinds) {
    const restricted = restrictedKindOf(kind);
    assert.equal(
      server.sql(name, `SELECT files.restricted_permission('${kind}')`),
      restricted === null ? '' : permissionOfRestrictedKind[restricted],
      kind,
    );
  }
  const gate = server.sql(
    name,
    `SELECT pg_get_functiondef('files.part_visible(text,boolean,text,text,uuid)'::regprocedure)`,
  );
  assert.ok(words(gate).includes(permissionOfReferenceDocument));
});

test('gate: every state, mark, permission and practice, and what each comes to [FR-P4-130, FR-P4-153, SR-P4-029]', () => {
  const states = [
    ...['waiting', 'reading', 'ready', 'needs_attention', 'failed'],
    ...['held', 'removed', 'quarantined', 'replaced_by_split', 'being_erased'],
  ];
  const open = states.slice(0, 5);
  // The permission that opens each kind, written here by hand.
  const opensWith: [kind: string | null, mark: string | null, permission: string][] = [
    [null, null, 'file.view'],
    ['clinical_note', null, 'file.view'],
    ['other', null, 'file.view'],
    ['insurer_reference_document', null, 'playbook.view'],
    ['coverage_answer', 'coverage_answer', 'coverage.answer.open'],
    ['insurer_contract', 'insurer_contract', 'feeschedule.view'],
    ['fee_schedule', 'fee_schedule', 'feeschedule.view'],
    ['schedule_confirmation', 'schedule_confirmation', 'feeschedule.view'],
    // Only one of the two says it: the document is restricted all the same.
    ['insurer_contract', null, 'feeschedule.view'],
    ['other', 'coverage_answer', 'coverage.answer.open'],
  ];
  const orNull = (text: string | null): string => (text === null ? 'NULL' : `'${text}'`);
  const kindsSql = opensWith
    .map(([kind, mark], at) => `(${String(at)}, ${orNull(kind)}, ${orNull(mark)})`)
    .join(', ');
  const held = [
    [],
    ...permissions.map((one) => [one]),
    ...permissions.flatMap((one, at) => permissions.slice(at + 1).map((other) => [one, other])),
    ['file.classify.confirm', 'file.download', 'file.upload'],
    [...permissions],
  ];
  let cells = 0;
  for (const holds of held) {
    for (const all of [false, true]) {
      const seen = JSON.parse(
        under(
          'rcm_owner_files',
          { all, practices: all ? [] : [a1], permissions: holds },
          `SELECT json_agg(json_build_array(s.state, o.ok, k.at, q.practice,
                    files.part_visible(s.state, o.ok, k.mark, k.kind, q.practice)))
             FROM unnest('{${states.join(',')}}'::text[]) AS s (state),
                  (VALUES (true), (false)) AS o (ok),
                  (VALUES ${kindsSql}) AS k (at, kind, mark),
                  (VALUES ('${a1}'::uuid), ('${a2}'), (NULL)) AS q (practice)`,
        ),
      ) as [string, boolean, number, string | null, boolean][];
      assert.equal(seen.length, 600);
      for (const [state, ok, at, practice, isVisible] of seen) {
        const [kind, mark, permission] = opensWith[at] ?? assert.fail();
        // A reference document is of the firm, and nothing else is.
        const isOfTheFirm = kind === 'insurer_reference_document';
        const isInScope =
          practice === null ? isOfTheFirm : !isOfTheFirm && (practice === a1 || all);
        const wanted = open.includes(state) && ok && isInScope && holds.includes(permission);
        const cell = [holds.join('+'), all, state, ok, kind, mark, practice].join(' ');
        assert.equal(isVisible, wanted, cell);
        cells += 1;
      }
    }
  }
  assert.equal(cells, 15_600);
  // A state that nobody wrote here, a kind of scope that is not the staff's, and no scope.
  const ask = (state: string, practice: string): string =>
    `SELECT files.part_visible('${state}', true, NULL,
              ${practice === 'NULL' ? `'insurer_reference_document'` : 'NULL'}, ${practice})`;
  const all = { permissions };
  assert.equal(under('rcm_owner_files', all, ask('ready', 'NULL')), 't');
  assert.equal(under('rcm_owner_files', all, ask('made_up', 'NULL')), 'f');
  for (const kind of ['portal', 'operator', 'platform', 'link']) {
    assert.equal(under('rcm_owner_files', { ...all, kind }, ask('ready', 'NULL')), 'f', kind);
  }
  assert.equal(server.sql(name, ask('ready', 'NULL')), 'f');
  assert.equal(server.sql(name, ask('ready', `'${a1}'`)), 'f');
});

test('gate: a holder of every ordinary file permission gets not_found from document.open on an insurer contract; a holder of feeschedule.view alone opens it [FR-P4-130, FR-P4-131]', async () => {
  const contract = placed({ kind: 'insurer_contract' });
  assert.deepEqual(await opened('ordinary', contract), no('not_found'));
  assert.deepEqual(await opened('ordinary', randomUUID()), no('not_found'));
  for (const who of ['answers', 'manager', 'playbook', 'administrator'] as const) {
    assert.notEqual((await opened(who, contract)).answer, 'ok', who);
  }
  const answer = await opened('pricing', contract);
  assert.deepEqual(answer, {
    answer: 'ok',
    output: {
      id: contract,
      practice: a1,
      received_file: null,
      number: 1,
      kind: 'insurer_contract',
      restricted_kind: 'insurer_contract',
      is_protected: false,
      state: 'ready',
      reason: null,
      page_count: 3,
      file_name: 'an invented name.pdf',
      received_at: '2027-01-15T12:00:00.000Z',
      origin: 'platform',
      version: 1,
      kind_state: null,
      kind_confidence: null,
    },
  });
  assert.equal((await opened('contracts', contract)).answer, 'ok');

  const answered = placed({ kind: 'coverage_answer' });
  assert.equal((await opened('answers', answered)).answer, 'ok');
  for (const who of ['ordinary', 'pricing', 'contracts'] as const) {
    assert.deepEqual(await opened(who, answered), no('not_found'), who);
  }
  const note = placed({ kind: 'clinical_note' });
  assert.equal((await opened('ordinary', note)).answer, 'ok');
  for (const who of ['pricing', 'answers', 'administrator'] as const) {
    assert.notEqual((await opened(who, note)).answer, 'ok', who);
  }
});

test('gate: the refused view is audited as document.opened, refused, and neither the event, the log nor the answer holds the kind [MU-P4-24, SR-P4-043]', async () => {
  const contract = placed({ kind: 'insurer_contract' });
  const answer = await opened('ordinary', contract);
  assert.deepEqual(answer, no('not_found'));
  await opened('pricing', contract);
  await decided('ordinary', contract, 'other', 'corrected');
  const of = { practice: a1, type: 'part', record: contract };
  assert.deepEqual(events(), [
    { action: 'document.opened', outcome: 'refused', ...of, detail: null },
    {
      action: 'document.opened',
      outcome: 'done',
      ...of,
      detail: { kind: 'insurer_contract', restricted_kind: 'insurer_contract' },
    },
    { action: 'document.kind.decided', outcome: 'refused', ...of, detail: null },
  ]);
  const refused = JSON.stringify(events().filter(({ outcome }) => outcome === 'refused'));
  for (const kind of documentKinds) {
    assert.ok(!refused.includes(kind), kind);
    assert.ok(!lines.some((line) => line.includes(`"${kind}"`)), kind);
  }
  assert.ok(!lines.some((line) => line.includes('invented name')));
});

test('gate: a document under another practice, another firm or a held one is not found [FR-P4-131]', async () => {
  const [mine, other] = [placed(), placed({ practice: a2 })];
  const theirs = placed({ firm: firmB, practice: b1 });
  assert.equal((await opened('ordinary', mine)).answer, 'ok');
  assert.equal((await opened('neighbour', other, a2)).answer, 'ok');
  assert.equal((await opened('foreign', theirs, b1)).answer, 'ok');
  for (const [who, part, practice] of [
    ['ordinary', other, a1],
    ['ordinary', other, a2],
    ['ordinary', theirs, a1],
    ['neighbour', mine, a2],
    ['foreign', mine, b1],
    // One who holds both practices names the wrong one, or none.
    ['manager', other, a1],
    ['manager', other, null],
    ['administrator', mine, a1],
  ] as const) {
    assert.notEqual((await opened(who, part, practice)).answer, 'ok', `${who} ${String(practice)}`);
  }
  assert.deepEqual(await opened('manager', other, a1), no('not_found'));
  assert.deepEqual(await opened('foreign', mine, b1), no('not_found'));
  for (const wanted of [
    ...['held', 'removed', 'quarantined', 'replaced_by_split', 'being_erased'].map((state) => ({
      state,
    })),
    { fileStateOk: false },
  ]) {
    const part = placed(wanted);
    assert.deepEqual(await opened('ordinary', part), no('not_found'), JSON.stringify(wanted));
  }
});

test('gate: a part of kind insurer_reference_document with no practice opens for a holder of playbook.view with the mark firm and not for file.view alone [FR-P4-153]', async () => {
  const manual = placed({ practice: null, kind: 'insurer_reference_document' });
  const answer = await opened('playbook', manual, null);
  assert.equal(answer.answer, 'ok');
  assert.deepEqual([answer.output?.practice, answer.output?.id], [null, manual]);
  assert.deepEqual(await opened('manager', manual, null), no('not_found'));
  assert.deepEqual(await opened('foreign', manual, null), no('not_found'));
  assert.deepEqual(idsOf(await listed('playbook', { practice: null })), [manual]);
  assert.deepEqual(idsOf(await listed('manager', { practice: null })), []);
  // A document of the firm has no practice for its event, so the detail names it.
  assert.deepEqual(events()[0], {
    action: 'document.opened',
    outcome: 'done',
    practice: null,
    type: null,
    record: null,
    detail: { part: manual, kind: 'insurer_reference_document', restricted_kind: null },
  });
});

test('gate: a holder of playbook.view with the mark assigned opens no reference document and lists none [FR-P4-153]', async () => {
  const manual = placed({ practice: null, kind: 'insurer_reference_document' });
  assert.deepEqual(await opened('assistant', manual, null), no('not_found'));
  assert.deepEqual(await opened('assistant', manual), no('not_found'));
  assert.deepEqual(await listed('assistant', { practice: null }), no('not_found'));
  const { output } = await listed('assistant');
  assert.deepEqual(output, { parts: [], count: 0 });
});

test('gate: a permission held for assigned practices opens nothing of the firm or of another practice, whatever the mark of file.view [FR-P4-130, FR-P4-153, FR-P2-022, SR-P2-057]', async () => {
  const contract = placed({ kind: 'insurer_contract' });
  const note = placed({ kind: 'clinical_note' });
  const other = placed({ kind: 'insurer_contract', practice: a2 });
  const manual = placed({ practice: null, kind: 'insurer_reference_document' });
  // The door is open to all four: file.view is held for the whole firm.
  assert.equal((await opened('bounded', note)).answer, 'ok');
  assert.equal((await opened('bounded', contract)).answer, 'ok');
  assert.deepEqual(idsOf(await listed('bounded')), [note, contract]);
  assert.deepEqual(await opened('bounded', other, a2), no('not_found'));
  assert.deepEqual(await listed('bounded', { practice: a2 }), no('not_found'));
  // The manual is of the firm: this is what their mark on playbook.view does not reach.
  assert.deepEqual((await listed('bounded', { practice: null })).output, { parts: [], count: 0 });
  assert.deepEqual(await opened('bounded', manual, null), no('not_found'));
});

test('gate: with every practice assigned, playbook.view for assigned practices still opens nothing of the firm [FR-P4-153, FR-P2-022, SR-P2-057]', async () => {
  const note = placed({ kind: 'clinical_note' });
  const manual = placed({ practice: null, kind: 'insurer_reference_document' });
  // The door is open to both: file.view is held for the whole firm.
  assert.equal((await opened('steward', note)).answer, 'ok');
  assert.deepEqual(await opened('steward', manual, null), no('not_found'));
  assert.deepEqual((await listed('steward', { practice: null })).output, { parts: [], count: 0 });
  assert.deepEqual(idsOf(await listed('playbook', { practice: null })), [manual]);
});

test('gate: a permission held for a team or for oneself opens no document [FR-P4-130, FR-P2-022, SR-P2-057]', async () => {
  const note = placed({ kind: 'clinical_note' });
  const contract = placed({ kind: 'insurer_contract' });
  const answered = placed({ kind: 'coverage_answer' });
  assert.equal((await opened('apprentice', note)).answer, 'ok');
  assert.deepEqual((await listed('apprentice')).output?.count, 1);
  assert.deepEqual(await opened('apprentice', contract), no('not_found'));
  assert.deepEqual(await opened('apprentice', answered), no('not_found'));
});

test('gate: a document of a practice is never a reference document, and one that says so is hidden from everyone [FR-P4-130, FR-P4-153]', async () => {
  const note = placed({ kind: 'clinical_note' });
  const reference = 'insurer_reference_document';
  assert.equal(await proposed(note, reference), 'check conflict');
  assert.deepEqual(await decided('ordinary', note, reference, 'corrected'), no('conflict'));
  assert.deepEqual(partRow(note), {
    document_kind: 'clinical_note',
    restricted_kind: null,
    version: 1,
  });
  assert.deepEqual(await opened('playbook', note), no('not_found'));
  assert.deepEqual(idsOf(await listed('playbook')), []);
  const wrong = placed({ kind: reference });
  for (const who of ['playbook', 'librarian', 'ordinary', 'manager', 'sorter'] as const) {
    assert.deepEqual(await opened(who, wrong), no('not_found'), who);
  }
  assert.deepEqual(idsOf(await listed('ordinary')), [note]);
});

test('gate: a document of several practices is not found, and in no list of the firm [FR-P4-131, FR-P4-158]', async () => {
  const shared = placed({ practice: null, count: 2 });
  const statement = placed({ practice: null, count: 2, kind: 'payment_statement' });
  for (const part of [shared, statement]) {
    assert.deepEqual(await opened('manager', part, null), no('not_found'));
    assert.deepEqual(await decided('sorter', part, 'other', 'corrected', null), no('not_found'));
    assert.equal(await proposed(part, 'other'), 'check not_found');
  }
  assert.deepEqual((await listed('manager', { practice: null })).output, { parts: [], count: 0 });
});

test('gate: parts_list and its count do not include the restricted part for a file.view holder; the same list for a feeschedule.view holder has it [FR-P4-131]', async () => {
  const note = placed({ kind: 'clinical_note' });
  const contract = placed({ kind: 'insurer_contract' });
  const plain = placed({ state: 'waiting' });
  placed({ state: 'held' });
  placed({ practice: a2 });
  placed({ firm: firmB, practice: b1 });
  const seen = await listed('ordinary');
  assert.deepEqual(seen, {
    answer: 'ok',
    output: {
      parts: [
        {
          id: plain,
          practice: a1,
          kind: null,
          restricted_kind: null,
          state: 'waiting',
          reason: null,
          page_count: 3,
          received_at: '2027-01-15T12:00:00.000Z',
          origin: 'platform',
        },
        {
          id: note,
          practice: a1,
          kind: 'clinical_note',
          restricted_kind: null,
          state: 'ready',
          reason: null,
          page_count: 3,
          received_at: '2027-01-15T12:00:00.000Z',
          origin: 'platform',
        },
      ],
      count: 2,
    },
  });
  const priced = await listed('pricing');
  assert.deepEqual([idsOf(priced), priced.output?.count], [[contract], 1]);
  assert.deepEqual(events(), [
    {
      action: 'document.listed',
      outcome: 'done',
      practice: a1,
      type: null,
      record: null,
      detail: { parts: [plain, note], count: 2 },
    },
    {
      action: 'document.listed',
      outcome: 'done',
      practice: a1,
      type: null,
      record: null,
      detail: { parts: [contract], count: 1 },
    },
  ]);
  // A filter finds nothing that the gate hides, and says so in the count too.
  const byKind = await listed('ordinary', { kinds: ['insurer_contract'] });
  assert.deepEqual([idsOf(byKind), byKind.output?.count], [[], 0]);
  const notes = await listed('ordinary', { kinds: ['clinical_note', 'other'] });
  assert.deepEqual([idsOf(notes), notes.output?.count], [[note], 1]);
  const waiting = await listed('ordinary', { states: ['waiting', 'failed'] });
  assert.deepEqual([idsOf(waiting), waiting.output?.count], [[plain], 1]);
  // The practice of the call is a filter too, for one who works for every practice.
  // Without one, the documents of the firm are listed, and those of no practice of it.
  const manual = placed({ practice: null, kind: 'insurer_reference_document' });
  const ofTheFirm = await listed('manager', { practice: null });
  assert.deepEqual(ofTheFirm.output, { parts: [], count: 0 });
  const manuals = await listed('playbook', { practice: null });
  assert.deepEqual([idsOf(manuals), manuals.output?.count], [[manual], 1]);
  assert.deepEqual(idsOf(await listed('manager')), [plain, note]);
  assert.deepEqual(idsOf(await listed('neighbour', { practice: a2 })).length, 1);
  assert.deepEqual(await listed('neighbour'), no('not_found'));
  assert.deepEqual(await listed('ordinary', { practice: null }), no('not_found'));
  assert.deepEqual((await listed('administrator')).answer, 'refused');
});

test('gate: a list goes on from its last document, also when that one is hidden in between [FR-P4-131]', async () => {
  const [first, second, third, fourth] = [placed(), placed(), placed(), placed()];
  const page = await listed('ordinary', { limit: 2 });
  assert.deepEqual([idsOf(page), page.output?.count], [[fourth, third], 4]);
  assert.deepEqual(await proposed(third, 'insurer_contract'), [
    { outcome: 'proposed', restricted: true },
  ]);
  const next = await listed('ordinary', { limit: 2, after: third });
  assert.deepEqual([idsOf(next), next.output?.count], [[second, first], 3]);
  assert.deepEqual(idsOf(await listed('ordinary', { limit: 2, after: first })), []);
  for (const limit of [0, 101]) {
    assert.equal((await listed('ordinary', { limit })).answer, 'invalid_input');
  }
  const ask = (limit: string): string =>
    `SELECT count(*) FROM files.parts_list('${a1}', NULL, NULL, NULL, ${limit})`;
  const scope = { permissions: ['file.view'] };
  assert.equal(under('rcm_application', scope, ask('200')), '3');
  for (const limit of ['0', '201', 'NULL']) {
    assert.throws(
      () => under('rcm_application', scope, ask(limit)),
      /a list holds 1 to 200 documents/,
    );
  }
});

test('gate: a part filed as other and then proposed insurer_contract by the worker is hidden at the next query [FR-P4-132]', async () => {
  const part = placed();
  assert.equal((await decided('ordinary', part, 'other', 'corrected')).answer, 'ok');
  assert.equal((await opened('ordinary', part)).answer, 'ok');
  // A person has decided, so the worker changes nothing. An undecided one it hides at once.
  assert.equal(await proposed(part, 'insurer_contract'), 'check conflict');
  assert.equal((await opened('ordinary', part)).answer, 'ok');
  const filed = placed({ kind: 'other' });
  assert.equal((await opened('ordinary', filed)).answer, 'ok');
  assert.deepEqual(await proposed(filed, 'insurer_contract', 0.4), [
    { outcome: 'proposed', restricted: true },
  ]);
  assert.deepEqual(await opened('ordinary', filed), no('not_found'));
  assert.deepEqual(idsOf(await listed('ordinary')), [part]);
  const { output } = await opened('pricing', filed);
  assert.deepEqual([output?.kind_state, output?.kind_confidence], ['proposed', 0.4]);
});

test('kind_propose: the row, the kind and the mark of the part; a second proposal replaces the first; after a decision a conflict [FR-P4-013, FR-P4-132]', async () => {
  const part = placed();
  assert.deepEqual(await proposed(part, 'clinical_note', 0.333), [
    { outcome: 'proposed', restricted: false },
  ]);
  const row = {
    firm_id: firmA,
    practice_id: a1,
    subject: 'kind',
    document_kind: 'clinical_note',
    none_found: false,
    confidence: 0.333,
    decided_by: null,
    was_decided: false,
    change_request_id: null,
    state: 'proposed',
    version: 1,
  };
  assert.deepEqual(kindRow(part), row);
  assert.deepEqual(partRow(part), {
    document_kind: 'clinical_note',
    restricted_kind: null,
    version: 2,
  });
  assert.deepEqual(await proposed(part, 'fee_schedule', 0.9), [
    { outcome: 'proposed', restricted: true },
  ]);
  assert.deepEqual(kindRow(part), {
    ...row,
    document_kind: 'fee_schedule',
    confidence: 0.9,
    version: 2,
  });
  assert.deepEqual(partRow(part), {
    document_kind: 'fee_schedule',
    restricted_kind: 'fee_schedule',
    version: 3,
  });
  // One permission opens both, so this is no way out. The next two are.
  assert.deepEqual(await proposed(part, 'insurer_contract'), [
    { outcome: 'proposed', restricted: true },
  ]);
  for (const kind of ['other', 'coverage_answer', null]) {
    assert.equal(await proposed(part, kind), 'check two_people_needed', String(kind));
  }
  assert.equal(partRow(part)?.restricted_kind, 'insurer_contract');
  assert.equal(kindRow(part)?.document_kind, 'insurer_contract');

  assert.equal((await decided('contracts', part, 'insurer_contract', 'confirmed')).answer, 'ok');
  for (const kind of ['fee_schedule', 'insurer_contract', 'other']) {
    assert.equal(await proposed(part, kind), 'check conflict', kind);
  }
  // Where code had looked and found nothing, a proposal takes the place of that.
  const unknown = placed();
  server.sql(
    name,
    `INSERT INTO files.classification_and_link (firm_id, practice_id, part_id, subject, none_found, state)
     VALUES ('${firmA}', '${a1}', '${unknown}', 'kind', true, 'proposed')`,
  );
  await proposed(unknown, 'other');
  assert.deepEqual(
    [kindRow(unknown)?.none_found, kindRow(unknown)?.document_kind],
    [false, 'other'],
  );
});

test('kind_propose: a step alone proposes, for a part of its firm and its practices that work is done on [FR-P4-132]', async () => {
  const [mine, other] = [placed(), placed({ practice: a2 })];
  const theirs = placed({ firm: firmB, practice: b1 });
  for (const part of [
    other,
    theirs,
    randomUUID(),
    placed({ state: 'held' }),
    placed({ fileStateOk: false }),
  ]) {
    assert.equal(await proposed(part, 'other'), 'check not_found');
  }
  for (const [kind, confidence] of [
    ['cheque', 0.5],
    [null, 0.5],
    ['other', 1.5],
  ] as const) {
    assert.match(String(await proposed(mine, kind, confidence)), /^check /);
  }
  assert.deepEqual(partRow(mine), { document_kind: null, restricted_kind: null, version: 1 });
  const ask = `SELECT outcome FROM files.kind_propose('${mine}', 'other', 0.5)`;
  assert.equal(under(jobLogin, { kind: 'job' }, ask), 'proposed');
  for (const kind of ['staff', 'portal', 'operator', 'platform', 'link']) {
    assert.throws(
      () => under(jobLogin, { kind }, ask),
      /a kind is proposed under the scope of a step/,
      kind,
    );
  }
  assert.throws(() => under('rcm_application', {}, ask), /permission denied for function/);
});

test('kind_decide: a proposed kind is confirmed, or corrected to another, with who and when [FR-P4-013, SR-P4-043]', async () => {
  const part = placed();
  await proposed(part, 'clinical_note', 0.7);
  // Nothing but the kind that was proposed can be confirmed.
  assert.deepEqual(await decided('ordinary', part, 'denial_letter', 'confirmed'), no('conflict'));
  const answer = await decided('ordinary', part, 'clinical_note', 'confirmed');
  assert.deepEqual(answer, { answer: 'ok', output: { kind: 'clinical_note', restricted: false } });
  const row = kindRow(part);
  assert.deepEqual(row, {
    firm_id: firmA,
    practice_id: a1,
    subject: 'kind',
    document_kind: 'clinical_note',
    none_found: false,
    confidence: 0.7,
    decided_by: readers.ordinary.account,
    was_decided: true,
    change_request_id: null,
    state: 'confirmed',
    version: 2,
  });
  // What is confirmed is not confirmed again, and a correction names another kind.
  for (const [kind, decision] of [
    ['clinical_note', 'confirmed'],
    ['denial_letter', 'confirmed'],
    ['clinical_note', 'corrected'],
  ] as const) {
    assert.deepEqual(await decided('ordinary', part, kind, decision), no('conflict'), kind);
  }
  assert.deepEqual(kindRow(part), row);
  assert.equal((await decided('ordinary', part, 'denial_letter', 'corrected')).answer, 'ok');
  assert.deepEqual(kindRow(part), {
    ...row,
    document_kind: 'denial_letter',
    confidence: null,
    state: 'corrected',
    version: 3,
  });
  // Into a restricted kind: the one who does it does not see the document any more.
  assert.deepEqual(await decided('ordinary', part, 'insurer_contract', 'corrected'), {
    answer: 'ok',
    output: { kind: 'insurer_contract', restricted: true },
  });
  assert.deepEqual(partRow(part), {
    document_kind: 'insurer_contract',
    restricted_kind: 'insurer_contract',
    version: 5,
  });
  assert.deepEqual(await opened('ordinary', part), no('not_found'));
  const change = { action: 'document.kind.decided', outcome: 'done', practice: a1, type: 'part' };
  const [confirmed, ...others] = events().filter(
    ({ action, outcome }) => action === 'document.kind.decided' && outcome === 'done',
  );
  assert.deepEqual(confirmed, {
    ...change,
    record: part,
    detail: {
      kind: 'clinical_note',
      state: 'confirmed',
      was: 'clinical_note',
      restricted: false,
    },
  });
  assert.deepEqual(
    others.map(({ detail }) => detail),
    [
      { kind: 'denial_letter', state: 'corrected', was: 'clinical_note', restricted: false },
      { kind: 'insurer_contract', state: 'corrected', was: 'denial_letter', restricted: true },
    ],
  );
});

test('kind_decide: moving insurer_contract to other, by a holder of file.classify.confirm and feeschedule.view, is refused two_people_needed; a direct update without change_request_id is refused by the trigger [FR-P4-133]', async () => {
  const part = placed();
  await proposed(part, 'insurer_contract');
  const before = [partRow(part), kindRow(part)];
  for (const kind of ['other', 'coverage_answer', 'insurer_reference_document']) {
    assert.deepEqual(await decided('contracts', part, kind, 'corrected'), no('conflict'), kind);
  }
  const ask = (kind: string): string =>
    `SELECT outcome FROM files.kind_decide('${part}', '${kind}', 'corrected')`;
  const holds = { permissions: ['feeschedule.view', 'file.classify.confirm'] };
  assert.throws(() => under('rcm_application', holds, ask('other')), /ERROR: {2}two_people_needed/);
  // The setting that lets a request through is none for the function.
  assert.throws(
    () =>
      under(
        'rcm_application',
        holds,
        `SET LOCAL rcm.files_change_request = '${randomUUID()}'; ${ask('other')}`,
      ),
    /ERROR: {2}two_people_needed/,
  );
  assert.deepEqual([partRow(part), kindRow(part)], before);
  assert.equal((await decided('contracts', part, 'fee_schedule', 'corrected')).answer, 'ok');
  assert.throws(
    () =>
      server.sql(
        name,
        `SET ROLE rcm_owner_files; UPDATE files.part SET document_kind = 'other' WHERE id = '${part}'`,
      ),
    /kind_two_people/,
  );
});

test('kind_guard: which changes of a kind need a request, whoever makes them [FR-P4-133]', () => {
  const change = (from: WantedPart, set: string, setting?: string): string => {
    const part = placed(from);
    try {
      server.sql(
        name,
        `BEGIN; SET LOCAL ROLE rcm_owner_files;
         ${setting === undefined ? '' : `SET LOCAL rcm.files_change_request = '${setting}';`}
         UPDATE files.part SET ${set} WHERE id = '${part}'; COMMIT;`,
      );
      return 'done';
    } catch (error) {
      return /ERROR:\s+(.*)/.exec(String(error))?.[1] ?? 'no error';
    }
  };
  const both = (kind: string, mark: string | null): string =>
    `document_kind = '${kind}', restricted_kind = ${mark === null ? 'NULL' : `'${mark}'`}`;
  const contract = { kind: 'insurer_contract' };
  assert.equal(change(contract, both('other', null)), 'kind_two_people');
  assert.equal(change(contract, both('other', null), ''), 'kind_two_people');
  assert.equal(change(contract, both('other', null), 'yes'), 'kind_two_people');
  assert.equal(change(contract, both('other', null), randomUUID()), 'done');
  assert.equal(change(contract, both('fee_schedule', 'fee_schedule')), 'done');
  assert.equal(
    change({ kind: 'fee_schedule' }, both('coverage_answer', 'coverage_answer')),
    'kind_two_people',
  );
  assert.equal(
    change({ kind: 'coverage_answer' }, both('fee_schedule', 'fee_schedule')),
    'kind_two_people',
  );
  assert.equal(change({ kind: 'other' }, both('insurer_contract', 'insurer_contract')), 'done');
  // The kind alone, the mark alone, and a row whose mark was never written.
  assert.equal(change(contract, `document_kind = 'other'`), 'kind_two_people');
  assert.equal(change(contract, `document_kind = NULL`), 'kind_two_people');
  assert.equal(change(contract, 'restricted_kind = NULL'), 'kind_two_people');
  assert.equal(
    change({ ...contract, restricted: null }, `document_kind = 'other'`),
    'kind_two_people',
  );
  // The mark says more than the kind: it goes no more than the kind would.
  assert.equal(
    change({ kind: 'other', restricted: 'coverage_answer' }, 'restricted_kind = NULL'),
    'kind_two_people',
  );
  assert.equal(change(contract, `state = 'removed'`), 'done');
});

test('kind_decide: only one who may, of a document that they see, under the practice that they name [FR-P4-130, FR-P4-133, SR-P2-057]', async () => {
  const [contract, note, other] = [
    placed({ kind: 'insurer_contract' }),
    placed({ kind: 'clinical_note' }),
    placed({ practice: a2, kind: 'clinical_note' }),
  ];
  assert.deepEqual(await decided('ordinary', contract, 'other', 'corrected'), no('not_found'));
  assert.deepEqual(await decided('contracts', note, 'other', 'corrected'), no('not_found'));
  assert.deepEqual(await decided('ordinary', other, 'other', 'corrected'), no('not_found'));
  assert.deepEqual(await decided('manager', note, 'other', 'corrected'), no('refused'));
  // One who works for every practice names the wrong one.
  assert.deepEqual(await decided('sorter', other, 'other', 'corrected'), no('not_found'));
  const ask = (part: string, decision = 'corrected'): string =>
    `SELECT outcome FROM files.kind_decide('${part}', 'other', '${decision}')`;
  const holds = { permissions: ['file.view', 'file.classify.confirm'] };
  assert.equal(under('rcm_application', holds, ask(note)), 'corrected');
  assert.throws(() => under('rcm_application', holds, ask(contract)), /ERROR: {2}not_found/);
  assert.throws(() => under('rcm_application', holds, ask(randomUUID())), /ERROR: {2}not_found/);
  assert.throws(() => under('rcm_application', holds, ask(note, 'proposed')), /ERROR: {2}conflict/);
  for (const stated of [
    { permissions: ['file.view'] },
    { ...holds, kind: 'portal' },
    { ...holds, kind: 'job' },
  ]) {
    assert.throws(
      () => under('rcm_application', stated, ask(note)),
      /a kind is decided by a person who may/,
    );
  }
  const everywhere = { ...holds, all: true, practices: [] };
  assert.equal(under('rcm_application', everywhere, ask(note)), 'corrected');
  assert.throws(
    () => under('rcm_application', { ...everywhere, firm: firmB }, ask(note)),
    /ERROR: {2}not_found/,
  );
  for (const id of [contract, note, other]) assert.equal(kindRow(id), undefined);
  // The same call again is the same decision, and no second one.
  const key = randomUUID();
  const input = { practice: a1, part: note, kind: 'other', decision: 'corrected' };
  assert.equal((await call('ordinary', 'kind.decide', input, key)).answer, 'ok');
  assert.deepEqual(await call('ordinary', 'kind.decide', input, key), {
    answer: 'ok',
    replayed: true,
    made: { part: note },
  });
  assert.equal(kindRow(note)?.version, 1);
});

test('kind_decide: one who may decide for assigned practices decides none of the firm or of another practice [FR-P4-130, FR-P2-022, SR-P2-057]', () => {
  const [note, other] = [
    placed({ kind: 'clinical_note' }),
    placed({ practice: a2, kind: 'clinical_note' }),
  ];
  const manual = placed({ practice: null, kind: 'insurer_reference_document' });
  const decides = (part: string, mark: string, more: Stated = {}): string =>
    under(
      'rcm_application',
      {
        permissions: ['file.view', 'playbook.view', 'file.classify.confirm'],
        marks: ['firm', 'firm', mark],
        ...more,
      },
      `SELECT outcome FROM files.kind_decide('${part}', 'other', 'corrected')`,
    );
  const mayNot = /a kind is decided by a person who may/;
  assert.equal(decides(note, 'assigned'), 'corrected');
  // They see the manual, and it is of the firm.
  assert.throws(() => decides(manual, 'assigned'), mayNot);
  assert.throws(() => decides(manual, 'assigned', { all: true, practices: [] }), mayNot);
  assert.throws(() => decides(manual, 'firm'), /ERROR: {2}conflict/);
  for (const mark of ['team', 'own']) assert.throws(() => decides(note, mark), mayNot);
  // What they do not see is not there, whatever they may.
  for (const part of [other, randomUUID()]) {
    for (const mark of ['assigned', 'firm', 'own']) {
      assert.throws(() => decides(part, mark), /ERROR: {2}not_found/, mark);
    }
  }
});

test('kind_decide: the kind of a document of the firm is confirmed, and no other kind is put in its place [FR-P4-013, FR-P4-153, SR-P4-043]', async () => {
  const reference = 'insurer_reference_document';
  const manual = placed({ practice: null, kind: reference });
  assert.deepEqual(await proposed(manual, 'other'), 'check conflict');
  assert.deepEqual(await proposed(manual, reference), [{ outcome: 'proposed', restricted: false }]);
  for (const kind of ['other', 'clinical_note', 'insurer_contract']) {
    const answer = await decided('librarian', manual, kind, 'corrected', null);
    assert.deepEqual(answer, no('conflict'), kind);
  }
  const ask = `SELECT outcome FROM files.kind_decide('${manual}', 'other', 'corrected')`;
  const holds = { permissions: ['playbook.view', 'file.classify.confirm'] };
  assert.throws(() => under('rcm_application', holds, ask), /ERROR: {2}conflict/);
  // Under a practice it is not there, and neither is one that its caller may not see.
  assert.deepEqual(await decided('librarian', manual, reference, 'confirmed'), no('not_found'));
  const hidden = await decided('sorter', manual, reference, 'confirmed', null);
  assert.deepEqual(hidden, no('not_found'));
  assert.deepEqual(await decided('librarian', manual, reference, 'confirmed', null), {
    answer: 'ok',
    output: { kind: reference, restricted: false },
  });
  assert.equal(kindRow(manual)?.state, 'confirmed');
  assert.deepEqual(events().at(-1), {
    action: 'document.kind.decided',
    outcome: 'done',
    practice: null,
    type: null,
    record: null,
    detail: {
      part: manual,
      kind: reference,
      state: 'confirmed',
      was: reference,
      restricted: false,
    },
  });
});

test('kind_propose: a proposal that meets a decision waits for it and then answers conflict [FR-P4-013, FR-P4-132]', async () => {
  const part = placed({ kind: 'clinical_note' });
  const isWaiting = (): boolean =>
    server.sql(
      name,
      `SELECT count(*) FROM pg_stat_activity WHERE datname = '${name}' AND wait_event_type = 'Lock'`,
    ) === '1';
  const action = 'document.kind.decided';
  let proposal: Promise<unknown> | undefined;
  const answer = await db.act(readerToken('ordinary'), { action }, async (tx) => {
    await tx.query(`SELECT files.kind_decide($1, 'other', 'corrected')`, [part]);
    proposal = proposed(part, 'insurer_contract');
    await until('the proposal waits for the document', 20, isWaiting);
    await tx.audit({ practice: a1, record: { type: 'part', id: part } });
    return 'decided';
  });
  assert.deepEqual(answer, { opened: true, value: 'decided' });
  assert.equal(await proposal, 'check conflict');
  assert.deepEqual(partRow(part), { document_kind: 'other', restricted_kind: null, version: 2 });
  assert.equal(kindRow(part)?.document_kind, 'other');
  assert.equal(kindRow(part)?.state, 'corrected');
});

test('gate: no scope but that of the staff reads a document, so nobody else reads a file name [FR-P4-005, SR-P4-029]', () => {
  const part = placed();
  const asks = {
    open: `SELECT count(*) FROM files.part_open('${part}')`,
    list: `SELECT count(*) FROM files.parts_list('${a1}', NULL, NULL, NULL, 10)`,
    count: `SELECT files.parts_count('${a1}', NULL, NULL)`,
  };
  for (const [of, ask] of Object.entries(asks)) {
    assert.equal(under('rcm_application', { permissions }, ask), '1', of);
    for (const kind of ['portal', 'operator', 'job', 'platform', 'link']) {
      assert.equal(under('rcm_application', { permissions, kind }, ask), '0', `${of} ${kind}`);
    }
    const ofB = { permissions, firm: firmB, all: true };
    assert.equal(under('rcm_application', ofB, ask), '0', of);
    assert.equal(server.sql(name, `SET ROLE rcm_application; ${ask}`), '0', of);
  }
});

test('rights: rcm_application has no SELECT on part and classification_and_link, and no other login a right on either [SR-P4-029]', () => {
  for (const table of ['files.part', 'files.classification_and_link']) {
    assert.equal(
      server.sql(
        name,
        `SELECT count(*) FROM pg_roles r
          CROSS JOIN unnest('{SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER}'::text[]) AS p (kind)
          WHERE r.rolcanlogin AND NOT r.rolsuper
            AND (has_table_privilege(r.oid, '${table}', p.kind)
                 OR CASE WHEN p.kind IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                         THEN has_any_column_privilege(r.oid, '${table}', p.kind) ELSE false END)`,
      ),
      '0',
      table,
    );
    assert.equal(
      server.sql(
        name,
        `SELECT string_agg(p.kind, ',' ORDER BY p.kind)
           FROM unnest('{SELECT,INSERT,UPDATE,DELETE,TRUNCATE}'::text[]) AS p (kind)
          WHERE has_table_privilege('rcm_owner_files', '${table}', p.kind)`,
      ),
      'DELETE,INSERT,SELECT,UPDATE',
      table,
    );
    for (const statement of [
      `SELECT FROM ${table}`,
      `UPDATE ${table} SET firm_id = firm_id`,
      `DELETE FROM ${table}`,
    ]) {
      for (const role of ['rcm_application', jobLogin]) {
        assert.throws(
          () => server.sql(name, `SET ROLE ${role}; ${statement}`),
          /permission denied for table/,
          `${role}: ${statement}`,
        );
      }
    }
  }
  // The owner changes and removes a row, for the functions that do.
  const part = placed();
  const byOwner = (sql: string): string =>
    server.sql(name, `SET ROLE rcm_owner_files; ${sql} WHERE id = '${part}' RETURNING state`);
  assert.equal(byOwner(`UPDATE files.part SET state = 'removed'`), 'removed');
  assert.equal(byOwner('DELETE FROM files.part'), 'removed');
});

test('classification table: a row holds the one value of its subject or nothing, and who decided it [FR-P4-013, FR-P4-073]', () => {
  const part = placed();
  const some = randomUUID();
  const refusedBy = (...rowsOfIt: Row[]): string | null => {
    const inserts = rowsOfIt.map((more) => {
      const row: Row = {
        firm_id: firmA,
        practice_id: a1,
        part_id: part,
        subject: 'kind',
        state: 'proposed',
        ...more,
      };
      const values = Object.values(row).map((value) => `'${String(value)}'`);
      return `INSERT INTO files.classification_and_link (${Object.keys(row).join(', ')}) VALUES (${values.join(', ')});`;
    });
    try {
      server.sql(name, `BEGIN; ${inserts.join(' ')} ROLLBACK;`);
      return null;
    } catch (error) {
      return /constraint "classification_and_link_(\w+)"/.exec(String(error))?.[1] ?? String(error);
    }
  };
  const kind = { document_kind: 'other' };
  const decidedBy = { decided_by: readers.ordinary.account, decided_at: '2027-01-15T12:00:00Z' };
  for (const fits of [
    [kind],
    [{ none_found: true }],
    [{ ...kind, confidence: 1 }],
    [{ ...kind, state: 'confirmed', ...decidedBy }],
    [
      { subject: 'claim', claim_id: some },
      { subject: 'claim', claim_id: randomUUID() },
    ],
    [{ subject: 'patient', patient_id: some }],
    [{ subject: 'insurer', insurer_id: some }],
    [{ subject: 'payment', payment_id: some }],
  ]) {
    assert.equal(refusedBy(...fits), null, JSON.stringify(fits));
  }
  for (const [constraint, ...others] of [
    ['value', {}],
    ['value', { ...kind, none_found: true }],
    ['value', { ...kind, claim_id: some }],
    ['value', { subject: 'claim', ...kind }],
    ['value', { claim_id: some }],
    ['value', { subject: 'patient', claim_id: some }],
    ['value', { subject: 'insurer', patient_id: some }],
    ['value', { subject: 'payment', insurer_id: some }],
    ['subject', { subject: 'page', ...kind }],
    ['document_kind', { document_kind: 'cheque' }],
    ['confidence', { ...kind, confidence: 1.1 }],
    ['state', { ...kind, state: 'made_up', ...decidedBy }],
    ['decided', { ...kind, state: 'confirmed' }],
    ['decided', { ...kind, ...decidedBy }],
    ['version', { ...kind, version: 0 }],
    ['practice', { ...kind, practice_id: b1 }],
    ['part', { ...kind, part_id: randomUUID() }],
    // A practice of the firm, and not the one of the document.
    ['part_practice', { ...kind, practice_id: a2 }],
    ['account', { ...kind, state: 'corrected', ...decidedBy, decided_by: readers.foreign.account }],
    ['subject_once', kind, { document_kind: 'fee_schedule' }],
    ['claim_once', { subject: 'claim', claim_id: some }, { subject: 'claim', claim_id: some }],
    [
      'payment_once',
      { subject: 'payment', payment_id: some },
      { subject: 'payment', payment_id: some },
    ],
  ] as [string, ...Row[]][]) {
    assert.equal(refusedBy(...others), constraint, JSON.stringify(others));
  }
  assert.equal(
    server.sql(name, `SELECT of_practice FROM audit.record_type WHERE code = 'classification'`),
    't',
  );
});
