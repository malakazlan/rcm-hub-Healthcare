import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import { openDesk, type Answer, type Desk, type Row, type Stated } from './test-support/desk.ts';
import { readers, type Reader } from './test-support/documents.ts';
import { keyedHash, newPart, type TestPart } from './test-support/stages.ts';
import { a1, a2, b1, firmA, firmB, people } from './test-support/uploads.ts';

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
  server.sql(
    name,
    `DELETE FROM files.text_flag; DELETE FROM files.text_version_state;
     DELETE FROM files.text_version; DELETE FROM files.page`,
  );
  desk.clear();
});
after(async () => {
  await desk.end();
  server.stop();
});

const no = (answer: string) => ({ answer });
const right = 'confirmed_against_image';
const region = { left: 10, top: 20, width: 300, height: 40 };

/** Writes a row as the superuser, whom no wall stops: the form of the row is all that is asked. */
const written = (table: string, row: Row): string => {
  const values = Object.values(row).map((value) =>
    value === null ? 'NULL' : `'${typeof value === 'string' ? value : JSON.stringify(value)}'`,
  );
  return `INSERT INTO files.${table} (${Object.keys(row).join()}) VALUES (${values.join()})`;
};
const versionOf = ({ part }: TestPart, number: number): string => {
  const id = randomUUID();
  const row = {
    ...{ id, firm_id: firmA, practice_id: a1, part_id: part, version_number: number },
    ...{ content_hash: keyedHash(1), made_by: 'reading' },
    reader_version: 'rd1-tess5.5.4-eng0123abcd-osd89abcdef',
  };
  server.sql(name, written('text_version', row));
  return id;
};
const flagRow = ({ part, pages }: TestPart, more: Row = {}): Row => ({
  ...{
    id: randomUUID(),
    firm_id: firmA,
    practice_id: a1,
    part_id: part,
    page_id: pages[0],
    region,
  },
  ...{ flag_kind: 'hidden_or_differing_text', raised_by: 'embedded_text_comparison' },
  ...{ state: 'open', ...more },
});
function flagged(part: TestPart, more: Row = {}): string {
  const row = flagRow(part, more);
  server.sql(name, written('text_flag', row));
  return String(row.id);
}
const document = (more: Parameters<typeof newPart>[2] = {}): TestPart =>
  newPart(server, name, { state: 'ready', pages: 1, ...more });
const stored = (id: string): Row =>
  desk.asked(
    `SELECT state, decision, resolved_by, version, resolved_at IS NOT NULL AS was_resolved,
            resolved_at BETWEEN now() - interval '5 minutes' AND now() AS is_new
       FROM files.text_flag WHERE id = '${id}'`,
  )[0] ?? assert.fail('no flag');
const untouched = {
  ...{ state: 'open', decision: null, resolved_by: null, version: 1 },
  ...{ was_resolved: false, is_new: null },
};
const resolve = (who: Reader, flag: string, more: Row = {}, key?: string): Promise<Answer> =>
  desk.call(who, 'flag.resolve', { practice: a1, flag, decision: right, ...more }, key);
const viewed = (who: Reader, { part }: TestPart, practice: string | null = a1): Promise<Answer> =>
  desk.call(who, 'flag.view', { practice, part });
/** A document of the firm itself: the manual of an insurer. */
function ofTheFirm(): TestPart {
  const made = document();
  server.sql(
    name,
    `UPDATE files.page SET practice_id = NULL WHERE part_id = '${made.part}';
     UPDATE files.part SET practice_id = NULL, document_kind = 'insurer_reference_document'
      WHERE id = '${made.part}'`,
  );
  return made;
}
const restrict = ({ part }: TestPart, kind = 'fee_schedule'): string =>
  server.sql(
    name,
    `UPDATE files.part SET document_kind = '${kind}', restricted_kind = '${kind}' WHERE id = '${part}'`,
  );

test('flag.resolve: a person confirms that they looked at the picture: the flag has who, when and what, and an event [FR-P4-129, FR-P4-020, SR-P4-043]', async () => {
  const flag = flagged(document());
  assert.deepEqual(await resolve('ordinary', flag), {
    ...{ answer: 'ok', output: { state: 'resolved' } },
  });
  assert.deepEqual(stored(flag), {
    ...{ state: 'resolved', decision: right, resolved_by: readers.ordinary.account, version: 2 },
    ...{ was_resolved: true, is_new: true },
  });
  assert.deepEqual(desk.events(), [
    {
      ...{
        action: 'flag.resolved',
        outcome: 'done',
        practice: a1,
        type: 'text_flag',
        record: flag,
      },
      detail: { decision: right },
    },
  ]);
});

test('flag.resolve: a second decision is a conflict and changes nothing, and the same key answers as before [FR-P4-129]', async () => {
  const flag = flagged(document());
  const key = randomUUID();
  assert.equal((await resolve('ordinary', flag, {}, key)).answer, 'ok');
  const was = stored(flag);
  assert.deepEqual(await resolve('sorter', flag), no('conflict'));
  assert.deepEqual(await resolve('ordinary', flag, {}, key), {
    ...{ answer: 'ok', replayed: true, made: { flag } },
  });
  assert.deepEqual(stored(flag), was);
});

test('flag.resolve: the other two decisions are of another flag, and are refused [FR-P4-129]', async () => {
  const made = document();
  const flag = flagged(made);
  for (const decision of ['split_per_patient', 'covers_one_patient', 'made_up', null]) {
    const { answer } = await resolve('ordinary', flag, { decision });
    assert.equal(answer, 'invalid_input', String(decision));
    assert.deepEqual(stored(flag), untouched);
  }
  // A flag that no decision is built for stays open, whatever is said of it.
  for (const flag_kind of ['several_patients', 'failed_validation']) {
    const other = flagged(made, { flag_kind });
    for (const decision of ['split_per_patient', 'covers_one_patient', right]) {
      assert.deepEqual(await resolve('ordinary', other, { decision }), no('invalid_input'));
    }
    assert.deepEqual(stored(other), untouched);
  }
});

test('flag.resolve: who may not see the document has one answer with a flag that is not there, and who may see it alone resolves nothing [FR-P4-130, SR-P4-029, NFR-ISO]', async () => {
  const flag = flagged(document());
  assert.deepEqual(await resolve('ordinary', randomUUID()), no('not_found'));
  // They work for both practices, and name the wrong one.
  assert.deepEqual(await resolve('sorter', flag, { practice: a2 }), no('not_found'));
  assert.deepEqual(await resolve('manager', flag), no('refused'));
  // The permission to decide opens no document.
  assert.deepEqual(await resolve('contracts', flag), no('not_found'));
  for (const state of ['held', 'removed', 'quarantined', 'being_erased', 'replaced_by_split']) {
    const hidden = flagged(document({ state }));
    assert.deepEqual(await resolve('ordinary', hidden), no('not_found'), state);
    assert.deepEqual(stored(hidden), untouched);
  }
  assert.deepEqual(stored(flag), untouched);
  assert.equal((await resolve('sorter', flag)).answer, 'ok');
});

test('flags: those of a document of a restricted kind are for who holds the permission of that kind [LD-F-49, FR-P4-130, FR-P4-131]', async () => {
  const made = document();
  const flag = flagged(made);
  restrict(made);
  assert.deepEqual(await resolve('ordinary', flag), no('not_found'));
  assert.deepEqual(await viewed('ordinary', made), no('not_found'));
  assert.deepEqual(stored(flag), untouched);
  assert.equal((await resolve('contracts', flag)).answer, 'ok');
});

test('flag.view: the flags of the version in force and those of none, open or resolved, and no others [FR-P4-129, FR-P4-020]', async () => {
  const made = document();
  const [page] = made.pages;
  const first = versionOf(made, 1);
  flagged(made, { text_version_id: first });
  const second = versionOf(made, 2);
  const open = flagged(made, { text_version_id: second });
  const plain = flagged(made, { page_id: null, region: null, flag_kind: 'failed_validation' });
  const done = flagged(made, { text_version_id: second });
  flagged(document(), {});
  assert.equal((await resolve('ordinary', done)).answer, 'ok');
  server.sql(name, 'DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record');
  server.sql(name, 'DELETE FROM audit.event');

  const { answer, output } = await viewed('ordinary', made);
  assert.equal(answer, 'ok');
  const flags = output?.flags as Row[];
  const common = { raised_by: 'embedded_text_comparison', decision: null, resolved_at: null };
  const byId = (one: Row, other: Row): number => (String(one.id) < String(other.id) ? -1 : 1);
  const last = flags.find(({ id }) => id === done);
  assert.ok(Math.abs(Date.parse(String(last?.resolved_at)) - Date.now()) < 300_000);
  const kind = 'hidden_or_differing_text';
  assert.deepEqual(
    [...flags].sort(byId),
    [
      { ...common, id: open, page, region, flag_kind: kind, state: 'open' },
      ...[
        {
          ...{ ...common, id: plain, page: null, region: null },
          ...{ flag_kind: 'failed_validation', state: 'open' },
        },
        {
          ...{ ...common, id: done, page, region, flag_kind: kind, state: 'resolved' },
          ...{ decision: right, resolved_at: last?.resolved_at },
        },
      ],
    ].sort(byId),
  );
  // A look at the flags is no event: that the document was opened is one.
  assert.deepEqual(desk.events(), []);
  assert.deepEqual((await viewed('ordinary', document())).output, { flags: [] });
});

test('flag.resolve: a flag of a document of the firm is for who confirms for the whole firm, and its event names it beside the decision [FR-P4-129, FR-P4-153, SR-P4-029]', async () => {
  const flag = flagged(ofTheFirm(), { practice_id: null });
  assert.deepEqual(await resolve('ordinary', flag, { practice: null }), no('not_found'));
  assert.deepEqual(await resolve('manager', flag, { practice: null }), no('refused'));
  // Without the permission of a manual it is not there, nor under a practice.
  assert.deepEqual(await resolve('sorter', flag, { practice: null }), no('not_found'));
  assert.deepEqual(await resolve('librarian', flag), no('not_found'));
  assert.deepEqual(stored(flag), untouched);
  // Nor is one of a practice a flag of the firm.
  const other = flagged(document());
  assert.deepEqual(await resolve('sorter', other, { practice: null }), no('not_found'));
  assert.deepEqual(stored(other), untouched);

  assert.equal((await resolve('librarian', flag, { practice: null })).answer, 'ok');
  assert.equal(stored(flag).resolved_by, readers.librarian.account);
  assert.deepEqual(desk.events().slice(-1), [
    {
      ...{ action: 'flag.resolved', outcome: 'done', practice: null, type: null, record: null },
      detail: { flag, decision: right },
    },
  ]);
});

test('flag.view: the flags of a document of the firm are for who sees files of the whole firm [FR-P4-129, FR-P4-153, SR-P4-029]', async () => {
  const made = ofTheFirm();
  const flag = flagged(made, { practice_id: null });
  const { answer, output } = await viewed('head', made, null);
  assert.deepEqual([answer, (output?.flags as Row[]).map(({ id }) => id)], ['ok', [flag]]);
  assert.deepEqual(await viewed('head', made), no('not_found'));
  assert.deepEqual(await viewed('ordinary', made, null), no('not_found'));
  assert.deepEqual(await viewed('manager', made, null), no('not_found'));
  assert.deepEqual(await viewed('head', document(), null), no('not_found'));
});

test('flag.view: who may not see the document is told that it is not there [FR-P4-130, SR-P4-029, NFR-ISO]', async () => {
  const made = document();
  flagged(made);
  assert.deepEqual(await viewed('neighbour', made, a2), no('not_found'));
  assert.deepEqual(await viewed('foreign', made, b1), no('not_found'));
  assert.deepEqual(await viewed('manager', made, a2), no('not_found'));
  assert.deepEqual(await viewed('ordinary', { ...made, part: randomUUID() }), no('not_found'));
  assert.deepEqual(await viewed('contracts', made), no('refused'));
  assert.deepEqual(await viewed('ordinary', document({ state: 'held' })), no('not_found'));
  assert.equal((await viewed('manager', made)).answer, 'ok');
});

/** What a call of a function is refused with under a scope that is written for it, or its answer. */
const under = (stated: Stated, sql: string, role = 'rcm_application'): string => {
  try {
    return desk.under(role, stated, sql);
  } catch (error) {
    return /ERROR:\s+(.*)/.exec(String(error))?.[1] ?? String(error);
  }
};

test('flags: the walls are those of the functions: the scope of a person, their practices, their permissions [SR-P4-029, NFR-ISO]', () => {
  const made = document();
  const flag = flagged(made);
  const both = ['file.view', 'file.classify.confirm'];
  const resolving = `SELECT outcome FROM files.flag_resolve('${flag}', '${right}')`;
  const viewing = `SELECT count(*) FROM files.flags_of('${a1}', '${made.part}')`;
  const denied = { resolve: /only by a person who may/, view: /only to a person who may/ };
  for (const kind of ['job', 'portal', 'operator', 'platform', 'link']) {
    assert.match(under({ kind, permissions: both }, resolving), denied.resolve, kind);
    assert.match(under({ kind, permissions: both }, viewing), denied.view, kind);
  }
  const ask = (stated: Stated): string[] => [under(stated, resolving), under(stated, viewing)];
  assert.deepEqual(ask({ permissions: both }), ['resolved', '1']);
  assert.deepEqual(ask({ permissions: [] }), ['not_found', 'not_found']);
  assert.deepEqual(ask({ permissions: both, practices: [a2] }), ['not_found', 'not_found']);
  assert.deepEqual(ask({ permissions: both, firm: firmB, all: true }), ['not_found', 'not_found']);
  assert.match(under({ permissions: ['file.view'] }, resolving), denied.resolve);
  // The permission is there and does not reach the practice.
  const marks = ['firm', 'own'];
  assert.match(under({ permissions: both, marks }, resolving), denied.resolve);
  // The kind opens the document, and its flags are for who may view files.
  restrict(made);
  assert.match(under({ permissions: ['feeschedule.view'] }, viewing), denied.view);
  const [other, practice] = [randomUUID(), a2];
  const elsewhere = `SELECT count(*) FROM files.flags_of('${practice}', '${made.part}')`;
  assert.equal(under({ permissions: both, all: true, practices: [] }, elsewhere), 'not_found');
  const missing = `SELECT count(*) FROM files.flags_of('${a1}', '${other}')`;
  assert.equal(under({ permissions: both }, missing), 'not_found');
});

test('flags: no login holds a right on the table, and its owner changes what a decision is and nothing else [SR-P4-029, SR-X-09]', () => {
  const mayUse = server.sql(
    name,
    `SELECT count(*) FROM pg_roles r, unnest('{SELECT,INSERT,UPDATE,REFERENCES}'::text[]) AS w (may)
      WHERE r.rolcanlogin AND NOT r.rolsuper AND has_any_column_privilege(r.oid, 'files.text_flag', w.may)`,
  );
  assert.equal(mayUse, '0');
  const flag = flagged(document());
  const change = (set: string): string =>
    under({}, `UPDATE files.text_flag SET ${set} WHERE id = '${flag}'`, 'rcm_owner_files');
  assert.equal(change('version = 2'), '');
  for (const set of ['region = NULL', "flag_kind = 'several_patients'", 'page_id = NULL']) {
    assert.match(change(set), /permission denied/, set);
  }
  assert.match(under({}, 'DELETE FROM files.text_flag', 'rcm_owner_files'), /permission denied/);
});

test('flags: a row is held to its form by the database [FR-P4-129]', () => {
  const made = document();
  const refusedBy = (more: Row): string | null => {
    try {
      server.sql(name, `BEGIN; ${written('text_flag', flagRow(made, more))}; ROLLBACK;`);
      return null;
    } catch (error) {
      return /constraint "(\w+)"|column "(\w+)"/.exec(String(error))?.slice(1).find(Boolean) ?? '';
    }
  };
  const resolved = {
    ...{ state: 'resolved', decision: right, resolved_by: people.biller.account },
    resolved_at: '2027-01-15T12:00:00Z',
  };
  for (const [more, constraint] of [
    [{}, null],
    [{ region: null, page_id: null }, null],
    [resolved, null],
    [{ ...resolved, state: 'open' }, 'text_flag_resolved'],
    [{ state: 'resolved' }, 'text_flag_resolved'],
    [{ ...resolved, decision: null }, 'text_flag_resolved'],
    [{ ...resolved, resolved_by: null }, 'text_flag_resolved'],
    [{ ...resolved, resolved_at: null }, 'text_flag_resolved'],
    [{ decision: right }, 'text_flag_resolved'],
    [{ state: 'made_up' }, 'text_flag_state'],
    [{ flag_kind: 'made_up' }, 'text_flag_flag_kind'],
    [{ raised_by: 'made_up' }, 'text_flag_raised_by'],
    [{ hit_kind: 'made_up' }, 'text_flag_hit_kind'],
    [{ ...resolved, decision: 'made_up' }, 'text_flag_decision'],
    [{ region: { ...region, left: -1 } }, 'text_flag_region'],
    [{ region: { ...region, width: 0 } }, 'text_flag_region'],
    [{ region: { ...region, height: 0.5 } }, 'text_flag_region'],
    [{ region: { ...region, top: '1' } }, 'text_flag_region'],
    [{ region: { ...region, text: 'x' } }, 'text_flag_region'],
    [{ region: [region] }, 'text_flag_region'],
    [{ region: 'null' }, 'text_flag_region'],
    [{ part_id: randomUUID() }, 'text_flag_part'],
    [{ page_id: randomUUID() }, 'text_flag_page'],
    [{ text_version_id: randomUUID() }, 'text_flag_version'],
    [{ practice_id: b1 }, 'text_flag_practice'],
    [{ ...resolved, resolved_by: people.elsewhere.account }, 'text_flag_resolved_by'],
  ] as const) {
    assert.equal(refusedBy(more), constraint, JSON.stringify(more));
  }
});

test('locks: a decision holds the page of the flag and then the flag [ADR-055]', () => {
  const body = server.sql(
    name,
    `SELECT prosrc FROM pg_proc WHERE oid = 'files.flag_resolve(uuid,text)'::regprocedure`,
  );
  const locks = body.matchAll(/FROM files\.(\w+) AS \w+(?:(?!;)[\s\S])*?FOR NO KEY UPDATE/g);
  assert.deepEqual(
    [...locks].map(([, table]) => table),
    ['page', 'text_flag'],
  );
});
