import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, beforeEach, test } from 'node:test';
import {
  catalogue,
  rows,
  stepKindList,
  stepKindRows,
  stepKinds,
  type Caller,
} from '@rcm/catalogue';
import { openDatabase, type Database } from '@rcm/data';
import { dispatcher, unrecordedTo, type Dispatcher, type Result } from '@rcm/dispatcher';
import { hashOf, purpose } from '@rcm/keyed-hash';
import { createLogger } from '@rcm/logger';
import { directoryStore } from '@rcm/object-store';
import { startServer, waitFor } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import { fileActions, fileOperations, fileService, type UploadPorts } from './index.ts';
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
import { a1, a2, b1, firmA, firmB } from './test-support/uploads.ts';

type Row = Record<string, unknown>;
type Answer = Result & { output?: Row; made?: Row; fields?: string[] };

const server = startServer();
const folder = mkdtempSync(join(tmpdir(), 'rcm-download-'));
for (const part of ['store', 'quarantine']) mkdirSync(join(folder, part));
const store = directoryStore(join(folder, 'store'));
const keys = memoryKeys();
const hashKeys = memoryHashKeys();
let name: string;
let db: Database;
let dispatch: Dispatcher['dispatch'];
let whereFrom: UploadPorts['whereFrom'];
/** What happens while the keys of hashes are asked for. */
let whileKeysAreAsked: () => void;
const lines: string[] = [];
const logger = createLogger({ service: 'test', build: 'dev' }, (line) => void lines.push(line));

before(async () => {
  const registry = catalogue(
    fileOperations({
      ...{ store, keys, logger, acceptedHashes: null },
      hashKeys: {
        hashKeys: (firm) => {
          whileKeysAreAsked();
          return hashKeys.hashKeys(firm);
        },
      },
      quarantine: testQuarantine(join(folder, 'quarantine')),
      whereFrom: () => whereFrom(),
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
  db = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables,
    connections: 3,
    onUnrecorded: unrecordedTo(logger),
  });
  ({ dispatch } = dispatcher({ registry, database: db, logger }));
});
beforeEach(() => {
  lines.length = 0;
  [keys.refusal, hashKeys.refusal] = [null, null];
  whereFrom = () => 'us';
  whileKeysAreAsked = () => undefined;
  server.sql(
    name,
    `DELETE FROM files.page_mask; DELETE FROM files.page;
     DELETE FROM files.ticket; DELETE FROM files.classification_and_link; DELETE FROM files.part;
     DELETE FROM files.received_file; DELETE FROM files.received_file_live_key; DELETE FROM files.stored_object;
     DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record; DELETE FROM audit.event;`,
  );
});
after(async () => {
  await db.end();
  rmSync(folder, { recursive: true, force: true });
  server.stop();
});

const sha256 = (bytes: Uint8Array | string): Buffer => createHash('sha256').update(bytes).digest();
const asked = (sql: string): Row[] =>
  JSON.parse(server.sql(name, `SELECT coalesce(json_agg(t), '[]') FROM (${sql}) t`)) as Row[];
const hex = (bytes: Uint8Array): string => `'\\x${Buffer.from(bytes).toString('hex')}'`;

interface Placed {
  part: string;
  bytes: Buffer;
  object: string;
  /** Where its sealed bytes are on the disk. */
  path: string;
}
/** A document with an object of its own, in a file of this kind. */
async function placed(
  wanted: WantedPart = {},
  { fileKind = 'pdf', bytes = randomBytes(500) }: { fileKind?: string | null; bytes?: Buffer } = {},
): Promise<Placed> {
  const { sql, receipt } = newPart(wanted);
  server.sql(name, sql);
  const [found] = asked(`SELECT id, practice_id FROM files.part WHERE receipt_id = '${receipt}'`);
  const { id: part, practice_id: practice } = found as { id: string; practice_id: string | null };
  const who = wanted.firm === firmB ? 'outsider' : 'keeper';
  const actor = { user: readers[who].account };
  const stored = await db.inScope(readerToken(who), (tx) =>
    fileService({ store, keys }).storeObject(
      tx,
      { owner: { type: 'part', id: part }, practice, actor },
      Readable.from([bytes]),
    ),
  );
  assert.ok(stored.opened);
  const { id: object, location } = stored.value;
  const firm = wanted.firm ?? firmA;
  server.sql(
    name,
    `UPDATE files.part SET object = '${object}', content_hash = ${hex(sha256(bytes))} WHERE id = '${part}';
     ${
       fileKind === null
         ? ''
         : `WITH file AS (
              INSERT INTO files.received_file (firm_id, receipt_id, content_hash, size, file_name, origin, object, state, file_kind)
              VALUES ('${firm}', '${receipt}', ${hex(sha256(bytes))}, 500, 'an invented name.pdf', 'platform', '${object}', 'sealed', '${fileKind}')
              RETURNING id)
            UPDATE files.part SET received_file_id = file.id FROM file WHERE files.part.id = '${part}'`
     }`,
  );
  return { part, bytes, object, path: join(folder, 'store', location) };
}

const call = (
  who: Reader,
  operation: string,
  input: unknown,
  { key = randomUUID(), caller = 'session' }: { key?: string; caller?: Caller } = {},
): Promise<Answer> =>
  dispatch({
    ...{ name: `file.download.${operation}`, caller, token: readerToken(who), input, key },
    origin: { sourceAddress: '203.0.113.7' },
  }) as Promise<Answer>;
const issued = (who: Reader, part: string, practice: string | null = a1): Promise<Answer> =>
  call(who, 'ticket', { practice, part });
const taken = (who: Reader, ticket: string, practice: string | null = a1): Promise<Answer> =>
  call(who, 'take', { practice, ticket });
async function ticketFor(who: Reader, part: string, practice: string | null = a1): Promise<string> {
  const { answer, output } = await issued(who, part, practice);
  assert.deepEqual([answer, output?.outcome], ['ok', 'issued'], JSON.stringify(output));
  return output?.ticket as string;
}
async function bytesOf({ output }: Answer): Promise<Buffer> {
  const pieces: Uint8Array[] = [];
  for await (const piece of output?.bytes as AsyncIterable<Uint8Array>) pieces.push(piece);
  return Buffer.concat(pieces);
}
const refusedBy = (cause: string): Answer => ({
  answer: 'ok',
  output: { outcome: 'refused', cause },
});

/** The events, each with its record and the tickets that it names. */
const events = (): Row[] =>
  asked(
    `SELECT e.action, e.outcome, e.practice_id AS practice, e.record_type AS type, r.subject_id AS record, e.detail,
            (SELECT array_agg(t.subject_id) FROM audit.event_record o JOIN audit.identity_record t
                 ON t.firm_id = o.firm_id AND t.internal_identifier = o.record_identifier
              WHERE o.event_id = e.id AND o.record_type = 'ticket') AS tickets
       FROM audit.event e LEFT JOIN audit.identity_record r
         ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier ORDER BY e.id`,
  );
const tickets = (): Row[] =>
  asked(
    `SELECT id, firm_id, practice_id, account_id, session_id, part_id, purpose, state, used_at IS NOT NULL AS was_used,
            extract(epoch FROM expires_at - issued_at)::integer AS seconds FROM files.ticket ORDER BY id`,
  );
/** The keyed hash of the bytes, by the key of the first firm that the tests hold. */
const keyedOf = (bytes: Uint8Array): Buffer =>
  Buffer.from(
    hashOf(
      purpose('file_content'),
      () => Uint8Array.from({ length: 32 }, (_, index) => index + 1),
      { sha256: sha256(bytes) },
    ),
  );
const shortOf = (bytes: Uint8Array): string => keyedOf(bytes).subarray(1, 5).toString('hex');
/** Made up, as the generator of invented people writes them. */
const person = { familyName: 'Hollowick', givenName: 'Adelka' };

test('ticket: the row holds the hash of the ticket, its account, its document and 60 seconds, and no login reads it [FR-P3-147, SR-P3-025]', async () => {
  const { part, bytes } = await placed();
  const { answer, output } = await issued('ordinary', part);
  assert.equal(answer, 'ok');
  assert.deepEqual(Object.keys(output ?? {}).sort(), ['expires_at', 'name', 'outcome', 'ticket']);
  const ticket = output?.ticket as string;
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/);
  const [row, ...more] = tickets();
  assert.deepEqual(more, []);
  const id = row?.id as string;
  assert.deepEqual(row, {
    ...{ id, firm_id: firmA, practice_id: a1, account_id: readers.ordinary.account },
    ...{ session_id: null, part_id: part, purpose: 'single_document', state: 'issued' },
    ...{ was_used: false, seconds: 60 },
  });
  const [hashes] = asked(
    `SELECT encode(ticket_hash, 'hex') AS ticket, encode(file_hash, 'hex') AS file FROM files.ticket`,
  );
  assert.deepEqual(hashes, {
    ticket: sha256(Buffer.from(ticket, 'base64url')).toString('hex'),
    file: keyedOf(bytes).toString('hex'),
  });
  for (const role of ['rcm_application', 'rcm_emergency', 'rcm_job_normal']) {
    assert.throws(
      () => server.sql(name, `SET ROLE ${role}; SELECT count(*) FROM files.ticket`),
      /permission denied/,
    );
  }
});

test('ticket: a second use is refused; after its time refused; another account refused; a ticket for part A opens no part B [FR-P3-147]', async () => {
  const one = await placed();
  const other = await placed();
  const ticket = await ticketFor('ordinary', one.part);
  // Another account of the same practice, and one of another firm: neither uses it up.
  assert.deepEqual(await taken('lead', ticket), refusedBy('unknown'));
  assert.deepEqual(await taken('outsider', ticket, b1), refusedBy('unknown'));
  assert.equal(tickets()[0]?.state, 'issued');
  // One who works for every practice uses it under no other practice than its own.
  const wide = await ticketFor('keeper', one.part);
  assert.deepEqual(await taken('keeper', wide, a2), refusedBy('unknown'));
  assert.equal((await taken('keeper', wide)).output?.outcome, 'taken');
  server.sql(name, `DELETE FROM files.ticket WHERE account_id = '${readers.keeper.account}'`);

  const first = await taken('ordinary', ticket);
  assert.equal(first.output?.outcome, 'taken');
  assert.equal(first.output.part, one.part);
  assert.ok((await bytesOf(first)).equals(one.bytes));
  assert.equal(one.bytes.equals(other.bytes), false);
  assert.deepEqual(await taken('ordinary', ticket), refusedBy('used'));
  assert.deepEqual(
    tickets().map(({ state, was_used }) => [state, was_used]),
    [['used', true]],
  );

  const late = await ticketFor('ordinary', other.part);
  server.sql(
    name,
    `UPDATE files.ticket SET issued_at = issued_at - interval '61 seconds', expires_at = expires_at - interval '61 seconds'
      WHERE state = 'issued'`,
  );
  assert.deepEqual(await taken('ordinary', late), refusedBy('expired'));
  const made = randomBytes(32).toString('base64url');
  assert.deepEqual(await taken('ordinary', made), refusedBy('unknown'));
});

test('ticket: of two uses at once one gets the file [FR-P3-147]', async () => {
  const { part } = await placed();
  const ticket = await ticketFor('ordinary', part);
  const both = await Promise.all([taken('ordinary', ticket), taken('ordinary', ticket)]);
  assert.equal(both.filter(({ output }) => output?.outcome === 'taken').length, 1);
  assert.deepEqual(await taken('ordinary', ticket), refusedBy('used'));
});

test('ticket: the row of the ticket holds: 30 to 120 seconds, a use with its time, a known purpose [FR-P3-147]', async () => {
  const { part } = await placed();
  await ticketFor('ordinary', part);
  for (const [change, constraint] of [
    [`expires_at = issued_at + interval '29 seconds'`, 'ticket_time'],
    [`expires_at = issued_at + interval '121 seconds'`, 'ticket_time'],
    [`state = 'used'`, 'ticket_used'],
    [`used_at = clock_timestamp()`, 'ticket_used'],
    [`state = 'open'`, 'ticket_state'],
    [`purpose = 'export'`, 'ticket_purpose'],
    [`ticket_hash = '\\x01'`, 'ticket_ticket_hash'],
    [`file_hash = '\\x01'`, 'ticket_file_hash'],
    [`practice_id = '${a2}'`, 'ticket_part_practice'],
    [`account_id = '${readers.outsider.account}'`, 'ticket_account'],
  ] as const) {
    assert.throws(
      () => server.sql(name, `UPDATE files.ticket SET ${change}`),
      new RegExp(`"${constraint}"`),
      change,
    );
  }
});

test('take: a right lost between the two steps refuses the download; a practice lost refuses it [FR-P3-148]', async () => {
  const { part } = await placed();
  const { account } = readers.leaver;
  const ticket = await ticketFor('leaver', part);
  const assignment = (state: string): string =>
    `UPDATE identity.practice_assignment SET state = '${state}', ended_at = ${state === 'ended' ? 'clock_timestamp()' : 'NULL'} WHERE account_id = '${account}'`;
  const role = (state: string): string =>
    `UPDATE identity.role_grant SET state = '${state}', ended_at = ${state === 'ended' ? 'clock_timestamp()' : 'NULL'} WHERE account_id = '${account}'`;

  server.sql(name, assignment('ended'));
  assert.deepEqual(await taken('leaver', ticket), { answer: 'not_found' });
  assert.deepEqual(await issued('leaver', part), { answer: 'not_found' });
  server.sql(name, `${assignment('in_force')}; ${role('ended')}`);
  assert.deepEqual(await taken('leaver', ticket), { answer: 'refused' });
  server.sql(name, role('in_force'));
  assert.deepEqual(
    events().map(({ action, outcome }) => [action, outcome]),
    [
      ['ticket.issued', 'done'],
      ['ticket.used', 'refused'],
      ['ticket.issued', 'refused'],
      ['ticket.used', 'refused'],
    ],
  );
  // Neither used it up, and with both rights again it opens the document.
  assert.equal((await taken('leaver', ticket)).output?.outcome, 'taken');
});

test('ticket: a document that the caller may not see gives none, in the words of one that is not there [FR-P3-148, FR-P4-023]', async () => {
  const ordinary = (await placed()).part;
  const contract = (await placed({ kind: 'fee_schedule' })).part;
  const elsewhere = (await placed({ practice: a2 })).part;
  const manual = (await placed({ practice: null, kind: 'insurer_reference_document' })).part;
  const held = (await placed({ state: 'removed' })).part;
  const unsound = (await placed({ fileStateOk: false })).part;
  const foreign = (await placed({ firm: firmB, practice: b1 })).part;
  const notFound = { answer: 'not_found' };
  assert.deepEqual(await issued('ordinary', randomUUID()), notFound);
  for (const [who, part, practice] of [
    // A restricted one asks for the permission of its kind as well (F-38).
    ['ordinary', contract, a1],
    ['ordinary', elsewhere, a1],
    ['ordinary', elsewhere, a2],
    ['ordinary', held, a1],
    ['ordinary', unsound, a1],
    ['keeper', ordinary, a2],
    ['keeper', ordinary, null],
    ['keeper', foreign, b1],
    ['keeper', manual, a1],
  ] as const) {
    assert.deepEqual(await issued(who, part, practice), notFound, `${who} ${String(practice)}`);
  }
  assert.deepEqual(tickets(), []);
  // Those who may.
  await ticketFor('lead', contract);
  const ticket = await ticketFor('keeper', manual, null);
  assert.equal((await taken('keeper', ticket, null)).output?.outcome, 'taken');
});

test('download: without file.download → forbidden; without a ticket → not_found; the event names the part [FR-P4-023]', async () => {
  const { part } = await placed();
  // Holds file.view for the whole firm, and may take nothing away.
  assert.deepEqual(await issued('manager', part), { answer: 'refused' });
  const ticket = await ticketFor('ordinary', part);
  assert.deepEqual(await taken('manager', ticket), { answer: 'refused' });
  assert.deepEqual(
    [events()[0]?.record, events()[1]?.record, events()[0]?.outcome],
    [part, part, 'refused'],
  );
  for (const none of ['', 'a', `${ticket}a`, ticket.slice(1), `${ticket.slice(1)}=`]) {
    const { answer, fields } = await taken('ordinary', none);
    assert.deepEqual([answer, fields], ['invalid_input', ['ticket']]);
  }
  // The last letter of 43 holds two bits of nothing: only one way of writing them is taken.
  const last = ticket.at(-1) ?? '';
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const twin = `${ticket.slice(0, -1)}${letters[letters.indexOf(last) + 1] ?? ''}`;
  assert.equal((await taken('ordinary', twin)).answer, 'invalid_input');
});

test('ticket: only a document that is ready gives one, and not one without its bytes [FR-P4-023]', async () => {
  for (const state of ['waiting', 'reading', 'failed']) {
    const { part } = await placed({ state });
    assert.deepEqual(await issued('ordinary', part), { answer: 'conflict' }, state);
  }
  const { part } = await placed();
  server.sql(name, `UPDATE files.part SET object = NULL WHERE id = '${part}'`);
  assert.deepEqual(await issued('ordinary', part), { answer: 'conflict' });
  await ticketFor('ordinary', (await placed({ state: 'needs_attention' })).part);
  assert.equal(tickets().length, 1);
});

test('take: a document hidden or no longer ready between the two steps is not downloaded, and the ticket is used up [FR-P3-148]', async () => {
  for (const change of [
    `state = 'removed'`,
    `state = 'reading'`,
    'file_state_ok = false',
    `document_kind = 'fee_schedule', restricted_kind = 'fee_schedule'`,
  ]) {
    const { part } = await placed();
    const ticket = await ticketFor('ordinary', part);
    server.sql(name, `UPDATE files.part SET ${change} WHERE id = '${part}'`);
    assert.deepEqual(await taken('ordinary', ticket), refusedBy('hidden'), change);
    assert.deepEqual(await taken('ordinary', ticket), refusedBy('used'), change);
  }
});

test('ticket: a document of which a page is masked, or is to be, or shows a cheque or a card, gives no ticket, and one that was issued before gives no byte [FR-P4-023, FR-P4-143, FR-P3-148]', async () => {
  /** Gives the document two pages, of which the second is as this says. */
  const paged = (part: string, second: string, mask = ''): void => {
    const pages = [`(1, 'none', NULL)`, `(2, ${second})`].join(', ');
    server.sql(
      name,
      `INSERT INTO files.page (firm_id, practice_id, part_id, file_page_number, part_page_number, width, height,
                               drawing_version, mask_state, page_kind)
       SELECT '${firmA}', '${a1}', '${part}', number, number, 1700, 2200, 'pd1-pdfium7000-pil13.0.0', mask, kind
         FROM (VALUES ${pages}) AS p (number, mask, kind);
       ${mask}`,
    );
  };
  /** A mask that its page does not tell of. */
  const masked = (part: string, state: string): string =>
    `INSERT INTO files.page_mask (firm_id, practice_id, page_id, whole_page, reason, proposed_by_code, state)
     SELECT firm_id, practice_id, id, true, 'cheque', true, '${state}' FROM files.page
      WHERE part_id = '${part}' AND part_page_number = 2`;
  for (const [second, state] of [
    [`'proposed', NULL`],
    [`'in_force', NULL`],
    [`'none', 'cheque'`],
    [`'none', 'card'`],
    [`'none', NULL`, 'proposed'],
    [`'none', NULL`, 'in_force'],
  ]) {
    const { part } = await placed();
    const ticket = await ticketFor('ordinary', part);
    paged(part, second ?? '', state && masked(part, state));
    const what = [second, state].join(' ');
    assert.deepEqual(await taken('ordinary', ticket), refusedBy('hidden'), what);
    assert.deepEqual(await issued('ordinary', part), { answer: 'conflict' }, what);
  }
  // A page of nothing to hide does not stop its document, nor does a mask that is over.
  for (const [second, state] of [
    [`'none', 'blank_or_separator'`],
    [`'none', NULL`, 'removed'],
    [`'none', NULL`, 'replaced'],
  ]) {
    const { part, bytes } = await placed();
    paged(part, second ?? '', state && masked(part, state));
    const answer = await taken('ordinary', await ticketFor('ordinary', part));
    assert.ok((await bytesOf(answer)).equals(bytes));
  }
});

test('the functions of a ticket ask for themselves: the staff, the right and the document [FR-P3-148, SR-P4-029]', async () => {
  const { part } = await placed();
  const contract = (await placed({ kind: 'fee_schedule' })).part;
  const waiting = (await placed({ state: 'waiting' })).part;
  const hash = hex(randomBytes(32));
  const ask = (who: Reader, sql: string): Promise<unknown> =>
    db.inScope(readerToken(who), (tx) => tx.query(sql));
  const issue = (of: string, time = '60 seconds'): string =>
    `SELECT * FROM files.ticket_issue('${of}', ${hash}, ${hex(randomBytes(33))}, interval '${time}')`;
  const no = (constraint: string) => ({ name: 'DatabaseError', constraint });
  await assert.rejects(ask('manager', issue(part)), no('not_found'));
  await assert.rejects(ask('ordinary', issue(contract)), no('not_found'));
  await assert.rejects(ask('ordinary', issue(waiting)), no('conflict'));
  await assert.rejects(ask('ordinary', issue(part, '121 seconds')), no('ticket_time'));
  await ask('ordinary', issue(part));
  for (const [who, of, count] of [
    ['manager', part, 0],
    ['ordinary', contract, 0],
    ['ordinary', part, 1],
    // One who works for all of another firm.
    ['outsider', part, 0],
  ] as const) {
    const found = await db.inScope(readerToken(who), (tx) =>
      tx.query('SELECT * FROM files.part_download($1)', [of]),
    );
    assert.equal(found.opened && found.value.length, count, who);
  }
  await assert.rejects(ask('outsider', issue(part)), no('not_found'));
  // Every other kind of scope, whose rights are those of the staff. A superuser writes it.
  const seenBy = (
    kind: string,
    of = part,
    marks = `'{file.view,file.download}', '{firm,firm}'`,
  ): string =>
    server.sql(
      name,
      `BEGIN;
       DO $$ BEGIN PERFORM platform.scope_write('${firmA}', '${readers.ordinary.account}', '${kind}', 'person',
         true, '{}', ${marks}, ${['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL'}, 'sample.run'); END $$;
       SET LOCAL ROLE rcm_application;
       SELECT count(*) FROM files.part_download('${of}');
       ROLLBACK;`,
    );
  // The right for the practices assigned takes no document of the firm away.
  const reference = (await placed({ practice: null, kind: 'insurer_reference_document' })).part;
  const forPractices = `'{file.view,playbook.view,file.download}', '{firm,firm,assigned}'`;
  assert.equal(seenBy('staff', reference, `'{playbook.view,file.download}', '{firm,firm}'`), '1');
  assert.equal(seenBy('staff', reference, forPractices), '0');
  assert.equal(seenBy('staff', part, forPractices), '1');
  assert.equal(seenBy('staff'), '1');
  for (const kind of ['portal', 'operator', 'job', 'platform', 'link']) {
    assert.equal(seenBy(kind), '0', kind);
  }
});

test('ticket: issued, used and refused each give one event with the part and the hash; a scan of events and logs finds no ticket [FR-P3-150, SR-P3-025]', async () => {
  const { part, bytes } = await placed();
  const hash_short = shortOf(bytes);
  const ticket = await ticketFor('ordinary', part);
  assert.equal((await taken('ordinary', ticket)).output?.outcome, 'taken');
  await taken('ordinary', ticket);
  const [row] = tickets();
  const known = {
    ...{ outcome: 'done', practice: a1, type: 'part', record: part, tickets: [row?.id] },
  };
  assert.deepEqual(events(), [
    { ...known, action: 'ticket.issued', detail: { outcome: 'issued', hash_short } },
    { ...known, action: 'ticket.used', detail: { outcome: 'taken', hash_short } },
    {
      ...known,
      action: 'ticket.used',
      detail: { outcome: 'refused', cause: 'used', hash_short },
    },
  ]);
  // One that nobody issued names no document, and one of another person is told as that.
  const unknown = randomBytes(32).toString('base64url');
  await taken('ordinary', unknown);
  assert.deepEqual(events()[3], {
    ...{ action: 'ticket.used', outcome: 'done', practice: a1, type: null, record: null },
    ...{ detail: { outcome: 'refused', cause: 'unknown' }, tickets: null },
  });

  const all = [
    lines.join('\n'),
    ...['audit.event', 'audit.event_record', 'files.ticket', 'platform.request_key'].map((table) =>
      server.sql(name, `SELECT coalesce(json_agg(t)::text, '') FROM ${table} t`),
    ),
    server.sql(name, 'SELECT json_agg(t) FROM platform.request_key_outcome t'),
  ].join('\n');
  assert.match(all, /ticket\.issued/);
  for (const one of [ticket, unknown]) {
    for (const form of [one, Buffer.from(one, 'base64url').toString('hex')]) {
      assert.equal(all.includes(form), false);
    }
  }
});

test('ticket: the same call with the same key gives no ticket again, and a new key a new one [FR-P3-147, SR-P3-025]', async () => {
  const { part } = await placed();
  const key = randomUUID();
  const input = { practice: a1, part };
  assert.equal((await call('ordinary', 'ticket', input, { key })).output?.outcome, 'issued');
  assert.deepEqual(await call('ordinary', 'ticket', input, { key }), {
    ...{ answer: 'ok', replayed: true, made: { outcome: 'issued' } },
  });
  assert.equal(tickets().length, 1);
  const ticket = await ticketFor('ordinary', part);
  assert.equal(tickets().length, 2);
  const take = { practice: a1, ticket };
  const first = await call('ordinary', 'take', take, { key });
  assert.deepEqual(first, { answer: 'key_reused' });
  const own = randomUUID();
  assert.equal((await call('ordinary', 'take', take, { key: own })).output?.outcome, 'taken');
  assert.deepEqual(await call('ordinary', 'take', take, { key: own }), {
    ...{ answer: 'ok', replayed: true, made: { outcome: 'taken' } },
  });
});

test('download: whereFrom abroad → refused; unknown → refused, at both steps, with an event [FR-P2-076, SR-P2-041]', async () => {
  const { part } = await placed();
  const ticket = await ticketFor('ordinary', part);
  const failing = (): never => {
    throw new Error('it does not know');
  };
  for (const place of [
    () => 'abroad' as const,
    () => 'unknown' as const,
    failing,
    // What a wrong implementation could say.
    () => 'US' as 'us',
  ]) {
    whereFrom = place;
    server.sql(
      name,
      'DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record; DELETE FROM audit.event',
    );
    assert.deepEqual(await issued('ordinary', part), refusedBy('location'));
    assert.deepEqual(await taken('ordinary', ticket), refusedBy('location'));
    assert.deepEqual(
      events().map(({ action, record, detail }) => [action, record, detail]),
      [
        ['ticket.issued', part, { outcome: 'refused', cause: 'location' }],
        ['ticket.used', null, { outcome: 'refused', cause: 'location' }],
      ],
    );
  }
  assert.deepEqual(
    tickets().map(({ state }) => state),
    ['issued'],
  );
  whereFrom = () => 'us';
  assert.equal((await taken('ordinary', ticket)).output?.outcome, 'taken');
});

test('download: a part received as "Smith John EOB.pdf" downloads as denial_letter-20261229-<8 hex>.pdf [FR-P4-084, SR-P4-028]', async () => {
  const given = `${person.familyName} ${person.givenName} EOB.pdf`;
  const { part } = await placed({ kind: 'denial_letter' });
  server.sql(name, `UPDATE files.part SET file_name = '${given}' WHERE id = '${part}'`);
  const today = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const { output } = await issued('ordinary', part);
  assert.match(output?.name as string, new RegExp(`^denial_letter-${today}-[0-9a-f]{8}\\.pdf$`));
  const answer = await taken('ordinary', output?.ticket as string);
  assert.equal(answer.output?.name, output?.name);
  assert.equal(answer.output?.reference, (output?.name as string).slice(-12, -4));
  const again = await issued('ordinary', part);
  assert.notEqual(again.output?.name, output?.name);
  const written = JSON.stringify([lines, events(), output, answer, again]);
  for (const word of [person.familyName, person.givenName, 'EOB']) {
    assert.equal(written.includes(word), false);
  }
});

test('download: each kind of file has its ending and its type, and one that is not known has none of its own [FR-P4-084, SR-P4-025]', async () => {
  for (const [fileKind, ending, type] of [
    ['pdf', 'pdf', 'application/pdf'],
    ['png', 'png', 'image/png'],
    ['jpeg', 'jpg', 'image/jpeg'],
    ['tiff', 'tiff', 'image/tiff'],
    ['csv', 'csv', 'text/csv'],
    ['xlsx', 'xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    // What came out of an archive is not itself one, and nothing says what it is.
    ['zip', 'bin', 'application/octet-stream'],
    ['x12', 'bin', 'application/octet-stream'],
    [null, 'bin', 'application/octet-stream'],
  ] as const) {
    const { part } = await placed({}, { fileKind });
    const { output } = await taken('ordinary', await ticketFor('ordinary', part));
    assert.match(output?.name as string, new RegExp(`^document-\\d{8}-[0-9a-f]{8}\\.${ending}$`));
    assert.equal(output?.content_type, type);
  }
});

test('download: an object that is withheld gives no ticket, and none that was withheld since is opened [FR-P4-081]', async () => {
  const { part, object } = await placed();
  const ticket = await ticketFor('ordinary', part);
  const asks = keys.requests.length;
  server.sql(name, `UPDATE files.stored_object SET state = 'withheld' WHERE id = '${object}'`);
  assert.deepEqual(await issued('ordinary', part), refusedBy('withheld'));
  assert.deepEqual(await taken('ordinary', ticket), refusedBy('withheld'));
  // Before the key is asked for.
  assert.equal(keys.requests.length, asks);
  assert.deepEqual(
    events()
      .slice(1)
      .map(({ action, record, detail }) => [action, record, (detail as Row).cause]),
    [
      ['ticket.issued', part, 'withheld'],
      ['ticket.used', part, 'withheld'],
    ],
  );
});

test('download: with no keys the answer is busy, and the ticket stays good [FR-P3-147]', async () => {
  const { part } = await placed();
  hashKeys.refusal = 'unavailable';
  assert.deepEqual(await issued('ordinary', part), { answer: 'busy' });
  assert.deepEqual(tickets(), []);
  hashKeys.refusal = null;
  const ticket = await ticketFor('ordinary', part);
  hashKeys.refusal = 'unavailable';
  assert.deepEqual(await taken('ordinary', ticket), { answer: 'busy' });
  hashKeys.refusal = null;
  keys.refusal = 'unavailable';
  assert.deepEqual(await taken('ordinary', ticket), { answer: 'busy' });
  assert.equal(tickets()[0]?.state, 'issued');
  keys.refusal = 'destroyed';
  assert.deepEqual(await taken('ordinary', ticket), { answer: 'not_found' });
  keys.refusal = null;
  assert.equal((await taken('ordinary', ticket)).output?.outcome, 'taken');
});

test('download: what the route tells afterwards is of this process alone, not of a session [ADR-040, FR-P4-023]', async () => {
  const { part, object } = await placed();
  const send = { practice: a1, part, reference: '0123abcd', hash_short: '89abcdef', size: 500 };
  const withhold = { practice: a1, part, object };
  assert.deepEqual(await call('ordinary', 'send', send), { answer: 'not_found' });
  assert.deepEqual(await call('ordinary', 'withhold', withhold), { answer: 'not_found' });
  assert.deepEqual(events(), []);

  const caller = 'machine';
  // The right and the document are asked for once more.
  assert.deepEqual(await call('manager', 'send', send, { caller }), { answer: 'refused' });
  assert.deepEqual(await call('ordinary', 'send', { ...send, part: randomUUID() }, { caller }), {
    answer: 'not_found',
  });
  assert.deepEqual(
    events().map(({ outcome }) => outcome),
    ['refused', 'refused'],
  );
  assert.deepEqual(await call('ordinary', 'send', send, { caller }), { answer: 'ok', output: {} });
  assert.deepEqual(events()[2], {
    ...{ action: 'file.downloaded', outcome: 'done', practice: a1, type: 'part', record: part },
    ...{ detail: { reference: '0123abcd', hash_short: '89abcdef', size: 500 }, tickets: null },
  });
  const stateOf = (): string =>
    server.sql(name, `SELECT state FROM files.stored_object WHERE id = '${object}'`);
  assert.equal(stateOf(), 'stored');
  assert.deepEqual(await call('ordinary', 'withhold', withhold, { caller }), {
    ...{ answer: 'ok', output: {} },
  });
  assert.equal(stateOf(), 'withheld');
  assert.deepEqual(events()[3], {
    ...{ action: 'integrity_failure', outcome: 'done', practice: a1, type: 'part', record: part },
    ...{ detail: { outcome: 'withheld' }, tickets: null },
  });
  // Under another practice than its own, and for one without the right.
  const other = { ...withhold, practice: a2 };
  assert.deepEqual(await call('keeper', 'withhold', other, { caller }), { answer: 'not_found' });
  assert.deepEqual(await call('manager', 'withhold', withhold, { caller }), { answer: 'refused' });
});

test('withhold: a hidden document is no reason to leave changed bytes in service [FR-P4-081]', async () => {
  for (const change of [
    `state = 'removed'`,
    'file_state_ok = false',
    `document_kind = 'fee_schedule', restricted_kind = 'fee_schedule'`,
  ]) {
    const { part, object } = await placed();
    server.sql(name, `UPDATE files.part SET ${change} WHERE id = '${part}'`);
    const input = { practice: a1, part, object };
    const answer = await call('ordinary', 'withhold', input, { caller: 'machine' });
    assert.equal(answer.answer, 'ok', change);
    const state = `SELECT state FROM files.stored_object WHERE id = '${object}'`;
    assert.equal(server.sql(name, state), 'withheld', change);
  }
});

test('withhold: of two at once the second waits for the row, sees it withheld and withholds nothing again [FR-P4-081, ADR-055]', async () => {
  const { part, object } = await placed();
  const input = { practice: a1, part, object };
  const table = 'files.stored_object';
  let second: Promise<Answer> | undefined;
  await db.inScope(readerToken('lead'), async (tx) => {
    await tx.takeLocks([{ table, ids: [object] }]);
    second = call('ordinary', 'withhold', input, { caller: 'machine' });
    await waitFor(
      'the second waits for a lock',
      () =>
        server.sql(
          name,
          `SELECT count(*) FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        ) === '1',
    );
    await tx.query(`UPDATE ${table} SET state = 'withheld' WHERE id = $1`, [object]);
  });
  assert.equal((await second)?.answer, 'ok');
  assert.deepEqual(
    events().map(({ action, detail }) => [action, detail]),
    [['integrity_failure', { outcome: 'was_withheld' }]],
  );
  assert.equal((await issued('ordinary', part)).output?.cause, 'withheld');
});

test('take: a ticket, its document and its object that disagree on the bytes give nothing [FR-P3-147, FR-P4-081]', async () => {
  const otherHash = hex(sha256('other bytes'));
  const changeHash = (part: string): void => {
    server.sql(name, `UPDATE files.part SET content_hash = ${otherHash} WHERE id = '${part}'`);
  };
  // The document is of other bytes than when the ticket was issued, and than its object.
  const one = await placed();
  const first = await ticketFor('ordinary', one.part);
  changeHash(one.part);
  // The ticket is of the document, and both are of other bytes than the object.
  const two = await placed();
  changeHash(two.part);
  const second = await ticketFor('ordinary', two.part);
  // The document and its object changed together, and the ticket is of what was there before.
  const three = await placed();
  const third = await ticketFor('ordinary', three.part);
  const four = await placed();
  server.sql(
    name,
    `UPDATE files.part SET object = NULL WHERE id = '${four.part}';
     UPDATE files.part SET object = '${four.object}', content_hash = ${hex(sha256(four.bytes))}
      WHERE id = '${three.part}'`,
  );
  for (const [part, object, ticket] of [
    [one.part, one.object, first],
    [two.part, two.object, second],
    [three.part, four.object, third],
  ] as const) {
    assert.deepEqual(await taken('ordinary', ticket), {
      ...{ answer: 'ok', output: { outcome: 'refused', cause: 'integrity', part, object } },
    });
    const { action, record, detail } = events().at(-1) ?? {};
    assert.deepEqual([action, record], ['ticket.used', part]);
    assert.equal((detail as Row).cause, 'integrity');
  }
  assert.deepEqual(
    tickets().map(({ state }) => state),
    ['used', 'used', 'used'],
  );
});

test('ticket: a document that is hidden or no longer ready since it was read gives none [FR-P3-148, FR-P4-023]', async () => {
  for (const [change, answer] of [
    [`state = 'removed'`, 'not_found'],
    [`state = 'reading'`, 'conflict'],
  ] as const) {
    const { part } = await placed();
    whileKeysAreAsked = () => {
      server.sql(name, `UPDATE files.part SET ${change} WHERE id = '${part}'`);
    };
    lines.length = 0;
    assert.deepEqual(await issued('ordinary', part), { answer }, change);
    // A refusal like any other, and no failure of ours.
    const codes = lines.map((line) => (JSON.parse(line) as { code: string }).code);
    assert.deepEqual(codes, ['operation.refused'], change);
  }
  assert.deepEqual(tickets(), []);
});

test('ticket: a hidden document is not told by the place of the call [FR-P3-148, FR-P2-076]', async () => {
  const { part } = await placed({ kind: 'fee_schedule' });
  whereFrom = () => 'unknown';
  assert.deepEqual(await issued('ordinary', part), { answer: 'not_found' });
  assert.deepEqual(
    events().filter(({ outcome, detail }) => outcome === 'done' || detail !== null),
    [],
  );
});

test('download: a changed byte ends the reading with an error before its end [FR-P4-081]', async () => {
  const { part, path } = await placed();
  const sealed = readFileSync(path);
  sealed[200] = (sealed[200] ?? 0) ^ 1;
  writeFileSync(path, sealed);
  const answer = await taken('ordinary', await ticketFor('ordinary', part));
  await assert.rejects(bytesOf(answer), { name: 'FileServiceError', reason: 'integrity' });
});

test('download: a document of the firm is named beside what its events tell [FR-P3-150]', async () => {
  const { part, bytes } = await placed({ practice: null, kind: 'insurer_reference_document' });
  const ticket = await ticketFor('keeper', part, null);
  await taken('keeper', ticket, null);
  const send = { practice: null, part, reference: '0123abcd', hash_short: '89abcdef', size: 500 };
  await call('keeper', 'send', send, { caller: 'machine' });
  assert.deepEqual(
    events().map(({ action, record, detail }) => [action, record, (detail as Row).part]),
    [
      ['ticket.issued', null, part],
      ['ticket.used', null, part],
      ['file.downloaded', null, part],
    ],
  );
  assert.equal((events()[0]?.detail as Row).hash_short, shortOf(bytes));
  // Whoever holds the right for the practices assigned alone reaches nothing of the firm.
  assert.deepEqual(await issued('ordinary', part, null), { answer: 'not_found' });
});
