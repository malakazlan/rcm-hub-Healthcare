import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import {
  catalogue,
  rows,
  stepKindList,
  stepKindRows,
  stepKinds,
  type Registry,
} from '@rcm/catalogue';
import { openDatabase, type Database } from '@rcm/data';
import { dispatcher, unrecordedTo, type Dispatcher, type Result } from '@rcm/dispatcher';
import { createLogger } from '@rcm/logger';
import { directoryStore, ObjectStoreError, type ObjectStore } from '@rcm/object-store';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import {
  fileActions,
  fileOperations,
  fileService,
  placeNotKnown,
  type UploadPorts,
} from './index.ts';
import { memoryKeys, type MemoryKeys } from './test-support/memory-keys.ts';
import {
  memoryHashKeys,
  testQuarantine,
  type MemoryHashKeys,
  type TestQuarantine,
} from './test-support/quarantine.ts';
import {
  a1,
  a2,
  b1,
  c1,
  firmA,
  firmB,
  nowhere,
  people,
  tokenOf,
  uploadsSql,
  type Person,
} from './test-support/uploads.ts';

const MiB = 1_048_576;
const server = startServer();
const roots: string[] = [];
let name: string;
let db: Database;

/** Every line that any call of this file wrote. */
const lines: string[] = [];
const logger = createLogger({ service: 'test', build: 'dev' }, (line) => void lines.push(line));

let folder: string;
let store: ObjectStore;
let keys: MemoryKeys;
let hashKeys: MemoryHashKeys;
let quarantine: TestQuarantine;
let dispatch: Dispatcher['dispatch'];

const basicPorts = (): UploadPorts => ({
  ...{ store, keys, hashKeys, quarantine, logger },
  ...{ acceptedHashes: null, whereFrom: placeNotKnown },
});
function registryOf(ports: UploadPorts): Registry {
  const registry = catalogue(fileOperations(ports), fileActions);
  assert.ok(registry.ok, registry.ok ? '' : registry.problems.join('\n'));
  return registry;
}
/** The way to the operations with these ports, some of which a test changes. */
const dispatchWith = (more: Partial<UploadPorts> = {}): Dispatcher['dispatch'] => {
  const ports = { ...basicPorts(), ...more };
  return dispatcher({ registry: registryOf(ports), database: db, logger }).dispatch;
};

before(async () => {
  name = await productDatabase(server);
  server.sql(
    name,
    `${uploadsSql}
     -- Two that send at once wait for each other, also on a slow machine.
     ALTER ROLE rcm_application IN DATABASE ${name} SET lock_timeout = '5s';`,
  );
  fresh();
  await release();
  const pooler = await productPooler(server);
  db = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables,
    connections: 4,
    onUnrecorded: unrecordedTo(logger),
  });
});
/** The operations, their actions and the step kinds of the product, as a release brings them. */
async function release(): Promise<void> {
  await bringRows(server, name, {
    ...rows(registryOf(basicPorts())),
    stepKinds: stepKindRows(
      stepKindList(
        stepKinds,
        tables.map((table) => table.name),
      ),
    ),
  });
}
/** A store, a quarantine and keys that nobody used. */
function fresh(): void {
  folder = mkdtempSync(join(tmpdir(), 'rcm-uploads-'));
  roots.push(folder);
  for (const part of ['store', 'quarantine']) mkdirSync(join(folder, part));
  store = directoryStore(join(folder, 'store'));
  quarantine = testQuarantine(join(folder, 'quarantine'));
  keys = memoryKeys();
  hashKeys = memoryHashKeys();
}
beforeEach(() => {
  fresh();
  dispatch = dispatchWith();
  lines.length = 0;
  server.sql(
    name,
    `DELETE FROM files.received_file; DELETE FROM files.received_file_live_key;
     DELETE FROM files.upload; DELETE FROM files.stored_object; DELETE FROM files.refused_file_record;
     DELETE FROM queue.step; DELETE FROM identity.job_practice; DELETE FROM identity.job;
     DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record; DELETE FROM audit.event;`,
  );
});
after(async () => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  await db.end();
  server.stop();
});

/** What a call came to. Its output is looked at by the test. */
type Answer = Result & { output?: Record<string, unknown> };
const call = (
  who: Person,
  operation: string,
  input: unknown,
  key = randomUUID(),
): Promise<Answer> =>
  dispatch({
    name: `file.upload.${operation}`,
    caller: 'session',
    token: tokenOf(who),
    input,
    key,
  }) as Promise<Answer>;
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

async function begun(who: Person, declared_size: number, practice: string = a1): Promise<string> {
  const answer = await call(who, 'begin', { practice, declared_size });
  assert.equal(answer.answer, 'ok');
  assert.equal(answer.output?.outcome, 'begun', JSON.stringify(answer));
  return String(answer.output.upload);
}
const sent = (who: Person, upload: string, offset: number, bytes: Uint8Array, practice = a1) =>
  call(who, 'chunk', { practice, upload, offset, bytes: base64(bytes) });
const completed = (who: Person, upload: string, file_name = 'invented.pdf', practice = a1) =>
  call(who, 'complete', { practice, upload, file_name });
/** Begins an upload and sends all of it in one chunk. */
async function brought(who: Person, bytes: Uint8Array, practice = a1): Promise<string> {
  const upload = await begun(who, bytes.length, practice);
  const answer = await sent(who, upload, 0, bytes, practice);
  assert.deepEqual(answer, ok({ outcome: 'stored', bytes_stored: bytes.length }));
  return upload;
}
const received = async (who: Person, bytes: Uint8Array, practice = a1): Promise<string> => {
  const answer = await completed(who, await brought(who, bytes, practice), undefined, practice);
  assert.equal(answer.output?.outcome, 'received', JSON.stringify(answer));
  return String(answer.output.received_file);
};
const ok = (output: Record<string, unknown>) => ({ answer: 'ok', output });
const no = (answer: string) => ({ answer });

type Row = Record<string, string | number | boolean | null>;
const rowsOf = (table: string, order = 'id'): Row[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(t ORDER BY t.${order}), '[]') FROM files.${table} t`,
    ),
  ) as Row[];
const fromPairs = (pairs: unknown[][]): Record<string, unknown> =>
  Object.fromEntries(pairs.map(([key, value]) => [String(key), value]));
/** An upload as the superuser reads it. */
const uploadRow = (id: string): Row =>
  rowsOf('upload').find((row) => row.id === id) ?? assert.fail('there is no such upload');
const stateOf = (id: string): unknown[] => {
  const { state, ended_at, bytes_stored } = uploadRow(id);
  return [state, ended_at !== null, bytes_stored];
};
/** How many transactions wait for a lock. */
const waitingForALock = (): number =>
  Number(server.sql(name, `SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock'`));
/** The names of the files in the quarantine. */
const waiting = (): string[] => readdirSync(quarantine.directory);
const chunkFile = (upload: string): string => join(quarantine.directory, `${upload}.chunks`);

/** The events of the files, oldest first: what they say, and of which record. */
const events = (): Record<string, unknown>[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(json_strip_nulls(json_build_object(
                'action', e.action, 'outcome', e.outcome, 'practice', e.practice_id,
                'type', e.record_type, 'record', r.subject_id, 'detail', e.detail,
                'hash', encode(e.content_hash, 'hex'))) ORDER BY e.id), '[]')
         FROM audit.event e
         LEFT JOIN audit.identity_record r
           ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier`,
    ),
  ) as Record<string, unknown>[];
const lastEvent = (): Record<string, unknown> => events().at(-1) ?? assert.fail('no event');
/** The codes and the fields of the lines, without what every line has. */
const said = (): Record<string, unknown>[] =>
  lines.map((line) => {
    const kept = Object.entries(JSON.parse(line) as Record<string, unknown>);
    const ofAll = ['time', 'service', 'build', 'error'];
    return Object.fromEntries(kept.filter(([field]) => !ofAll.includes(field)));
  });
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The clear bytes of a stored object. */
async function opened(id: string): Promise<Buffer> {
  const answer = await db.inScope(tokenOf('lead'), async (tx) => {
    const parts: Uint8Array[] = [];
    const actor = { user: people.lead.account };
    for await (const part of await fileService({ store, keys }).openObject(tx, id, actor)) {
      parts.push(part);
    }
    return Buffer.concat(parts);
  });
  assert.ok(answer.opened);
  return answer.value;
}

test('upload: a holder of file.upload begins, sends and completes an upload for a practice they hold [FR-P4-001]', async () => {
  const bytes = randomBytes(4 * MiB + 1234);
  const upload = await begun('biller', bytes.length);
  for (let offset = 0; offset < bytes.length; offset += MiB) {
    const part = bytes.subarray(offset, offset + MiB);
    assert.deepEqual(
      await sent('biller', upload, offset, part),
      ok({ outcome: 'stored', bytes_stored: offset + part.length }),
    );
  }
  const seen = await call('biller', 'view', { practice: a1, upload });
  const { expires_at, ...state } = seen.output ?? {};
  assert.deepEqual(state, {
    state: 'open',
    bytes_stored: bytes.length,
    declared_size: bytes.length,
    received_file: null,
  });
  const [row] = rowsOf('upload');
  assert.equal(
    new Date(String(expires_at)).getTime() - new Date(String(row?.started_at)).getTime() >=
      86_399_999,
    true,
  );
  assert.deepEqual(waiting(), [`${upload}.chunks`]);

  const answer = await completed('biller', upload, 'an invented file.pdf');
  const file = String(answer.output?.received_file);
  assert.deepEqual(answer, ok({ outcome: 'received', received_file: file }));
  const done = uploadRow(upload);
  assert.deepEqual([done.state, done.received_file_id], ['complete', file]);
  assert.notEqual(done.ended_at, null);
  assert.deepEqual(waiting(), []);

  assert.deepEqual(events(), [
    {
      action: 'file.upload.begun',
      outcome: 'done',
      practice: a1,
      type: 'upload',
      record: upload,
      detail: { declared_size: bytes.length, outcome: 'begun' },
    },
    {
      action: 'file.upload.viewed',
      outcome: 'done',
      practice: a1,
      type: 'upload',
      record: upload,
    },
    {
      action: 'file.received',
      outcome: 'done',
      practice: a1,
      type: 'received_file',
      record: file,
      detail: { size: bytes.length, outcome: 'received', hash_key_version: 1 },
      // Of the content under the key of the firm, as the live key has it after its version.
      hash: String(rowsOf('received_file_live_key')[0]?.content_hash).slice('\\x01'.length),
    },
  ]);
  assert.deepEqual(said(), []);
});

test('receipt: an arrival is one received file in the state received, with its sealed object [FR-P4-050]', async () => {
  const bytes = randomBytes(3 * MiB + 7);
  const file = await received('biller', bytes);
  const [row, ...others] = rowsOf('received_file');
  const [key, ...otherKeys] = rowsOf('received_file_live_key');
  const [object, ...otherObjects] = rowsOf('stored_object');
  assert.ok(row && key && object);
  assert.deepEqual([others, otherKeys, otherObjects], [[], [], []]);
  assert.deepEqual(row, {
    id: file,
    firm_id: firmA,
    receipt_id: key.id,
    upload_id: rowsOf('upload')[0]?.id,
    content_hash: `\\x${sha256(bytes)}`,
    size: bytes.length,
    file_name: 'invented.pdf',
    origin: 'upload',
    origin_account_id: people.biller.account,
    received_at: row.received_at,
    earlier_receipt_id: null,
    erase_when_unheld: false,
    object: object.id,
    state: 'received',
    version: 1,
    file_kind: null,
    failed_attempts: 0,
    reason: null,
    given_up_at: null,
  });
  assert.deepEqual(
    [object.owner_type, object.owner_id, object.practice_id, object.wrapped_by],
    ['received_file', file, null, 'firm_key'],
  );
  assert.deepEqual(await store.list(), [object.location]);
  assert.ok((await opened(String(object.id))).equals(bytes));
});

test('upload: a file of one byte is a file [FR-P4-001]', async () => {
  await received('biller', Uint8Array.of(7));
  assert.equal(rowsOf('received_file')[0]?.size, 1);
});

test('upload: an interrupted upload goes on from bytes_stored, and a user who lost the practice cannot [FR-P4-030]', async () => {
  const bytes = randomBytes(300);
  const upload = await begun('biller', 300);
  const part = (from: number): Buffer => bytes.subarray(from, from + 100);
  const key = randomUUID();
  const second = { practice: a1, upload, offset: 100, bytes: base64(part(100)) };
  await sent('biller', upload, 0, part(0));
  assert.deepEqual(
    await call('biller', 'chunk', second, key),
    ok({ outcome: 'stored', bytes_stored: 200 }),
  );

  assert.equal((await call('biller', 'view', { practice: a1, upload })).output?.bytes_stored, 200);
  // One at another place is no part of it, and one that is sent again is told what it did.
  for (const offset of [0, 100, 199, 201]) {
    assert.deepEqual(await sent('biller', upload, offset, part(0)), no('conflict'), String(offset));
  }
  assert.deepEqual(await call('biller', 'chunk', second, key), {
    answer: 'ok',
    replayed: true,
    made: { outcome: 'stored', bytes_stored: 200 },
  });
  assert.deepEqual(stateOf(upload), ['open', false, 200]);
  // Nor is it complete before all of it is there.
  assert.deepEqual(await completed('biller', upload), no('conflict'));
  await sent('biller', upload, 200, part(200));
  assert.equal((await completed('biller', upload)).output?.outcome, 'received');
  assert.ok((await opened(String(rowsOf('stored_object')[0]?.id))).equals(bytes));

  const left = await begun('leaver', 4);
  await sent('leaver', left, 0, Buffer.from('ab'));
  const assignment = (set: string): void => {
    server.sql(
      name,
      `UPDATE identity.practice_assignment SET ${set} WHERE account_id = '${people.leaver.account}'`,
    );
  };
  assignment(`state = 'ended', ended_at = clock_timestamp()`);
  try {
    // A practice that is not theirs is told as one that is not there.
    assert.deepEqual(await sent('leaver', left, 2, Buffer.from('cd')), no('not_found'));
    assert.deepEqual(await completed('leaver', left), no('not_found'));
    assert.deepEqual(stateOf(left), ['open', false, 2]);
    assert.deepEqual(said().at(-1), {
      level: 'warn',
      code: 'operation.refused',
      op: 'file.upload.complete',
      answer: 'not_found',
      reason: 'scope',
    });
  } finally {
    assignment(`state = 'in_force', ended_at = NULL`);
  }
  assert.equal((await sent('leaver', left, 2, Buffer.from('cd'))).answer, 'ok');
});

test('upload: a chunk after the permission is gone is refused [SR-P4-021]', async () => {
  const upload = await begun('mover', 4);
  await sent('mover', upload, 0, Buffer.from('ab'));
  const role = (set: string): void => {
    server.sql(
      name,
      `UPDATE identity.role_grant SET ${set} WHERE account_id = '${people.mover.account}'`,
    );
  };
  role(`state = 'ended', ended_at = clock_timestamp()`);
  try {
    assert.deepEqual(await sent('mover', upload, 2, Buffer.from('cd')), no('refused'));
    assert.deepEqual(await completed('mover', upload), no('refused'));
  } finally {
    role(`state = 'in_force', ended_at = NULL`);
  }
  assert.deepEqual(stateOf(upload), ['open', false, 2]);
  assert.equal(readFileSync(chunkFile(upload), 'latin1'), 'ab');
});

test('upload: a second user with the identifier, and two chunks at once, are refused [SR-P4-022]', async () => {
  const upload = await begun('biller', 6);
  await sent('biller', upload, 0, Buffer.from('ab'));
  const before = uploadRow(upload);
  for (const who of ['colleague', 'lead'] as const) {
    assert.deepEqual(await sent(who, upload, 2, Buffer.from('xx')), no('not_found'));
    assert.deepEqual(await completed(who, upload), no('not_found'));
    for (const operation of ['view', 'cancel']) {
      assert.deepEqual(await call(who, operation, { practice: a1, upload }), no('not_found'));
    }
  }
  assert.deepEqual(uploadRow(upload), before);
  // Nor its own user under another practice, nor under an identifier of nothing.
  const lead = await begun('lead', 6);
  assert.deepEqual(await sent('lead', lead, 0, Buffer.from('ab'), a2), no('not_found'));
  assert.deepEqual(await completed('lead', lead, 'x', a2), no('not_found'));
  assert.deepEqual(await call('lead', 'view', { practice: a2, upload: lead }), no('not_found'));
  assert.deepEqual(await call('lead', 'cancel', { practice: a2, upload: lead }), no('not_found'));
  assert.deepEqual(await sent('biller', nowhere, 0, Buffer.from('ab')), no('not_found'));

  const both = ['cd', 'CD'];
  const answers = await Promise.all(
    both.map((text) => sent('biller', upload, 2, Buffer.from(text))),
  );
  const first = answers.findIndex(({ answer }) => answer === 'ok');
  assert.deepEqual(answers[first], ok({ outcome: 'stored', bytes_stored: 4 }));
  assert.deepEqual(answers[1 - first], no('conflict'));
  assert.deepEqual(stateOf(upload), ['open', false, 4]);
  assert.equal(readFileSync(chunkFile(upload), 'latin1'), `ab${both[first] ?? ''}`);
});

test('upload: a chunk writes nothing while another act holds the upload, and then finds its place taken [SR-P4-022]', async () => {
  const upload = await begun('biller', 6);
  await sent('biller', upload, 0, Buffer.from('ab'));
  let second: Promise<Answer> | undefined;
  const first = await db.inScope(tokenOf('biller'), async (tx) => {
    await tx.takeLocks([{ table: 'files.upload', ids: [upload] }]);
    second = sent('biller', upload, 2, Buffer.from('xx'));
    const until = Date.now() + 4000;
    while (waitingForALock() !== 1) {
      assert.ok(Date.now() < until, 'the second chunk does not wait');
      await setTimeout(20);
    }
    assert.equal(readFileSync(chunkFile(upload), 'latin1'), 'ab');
    await tx.query('UPDATE files.upload SET bytes_stored = 4 WHERE id = $1', [upload]);
  });
  assert.ok(first.opened);
  assert.deepEqual(await second, no('conflict'));
  assert.equal(readFileSync(chunkFile(upload), 'latin1'), 'ab');
});

test('upload: 200 MB + 1 is refused at begin, and a chunk past the declared size cancels the upload [FR-P4-003]', async () => {
  const wrong = { answer: 'invalid_input', fields: ['declared_size'] };
  for (const declared_size of [209_715_201, 0, -1, 1.5, '7', null]) {
    assert.deepEqual(await call('biller', 'begin', { practice: a1, declared_size }), wrong);
  }
  await begun('biller', 209_715_200);

  const upload = await begun('biller', 5);
  await sent('biller', upload, 0, Buffer.from('abc'));
  assert.deepEqual(
    await sent('biller', upload, 3, Buffer.from('def')),
    ok({ outcome: 'cancelled', reason: 'over_declared_size' }),
  );
  assert.deepEqual(stateOf(upload), ['cancelled', true, 3]);
  assert.deepEqual(waiting(), []);
  assert.deepEqual(await sent('biller', upload, 3, Buffer.from('de')), no('not_found'));
  // Its row stays, and says what became of it.
  const seen = await call('biller', 'view', { practice: a1, upload });
  assert.equal(seen.output?.state, 'cancelled');
});

test('upload: the first chunk can be the one that is too long [FR-P4-003, ST-P4-006]', async () => {
  const upload = await begun('biller', 2);
  assert.equal((await sent('biller', upload, 0, Buffer.from('abc'))).output?.outcome, 'cancelled');
  assert.deepEqual(waiting(), []);
});

test('upload: a quarantine at 85 per cent refuses begin with the reason, and a running one goes on [ST-P4-005]', async () => {
  const upload = await begun('biller', 4);
  const size = 1_000_000_000;
  const refused = ok({ outcome: 'refused', reason: 'storage_full' });
  const begin = () => call('biller', 'begin', { practice: a1, declared_size: 10 });
  for (const free of [140_000_000, 149_999_999, 0, Number.NaN]) {
    quarantine.says = { free, size };
    assert.deepEqual(await begin(), refused, String(free));
  }
  assert.deepEqual(lastEvent(), {
    action: 'file.upload.begun',
    outcome: 'done',
    practice: a1,
    detail: { declared_size: 10, outcome: 'refused' },
  });
  assert.equal(rowsOf('upload').length, 1);
  assert.equal((await sent('biller', upload, 0, Buffer.from('abcd'))).answer, 'ok');
  assert.equal((await completed('biller', upload)).output?.outcome, 'received');
  quarantine.says = { free: 150_000_000, size };
  assert.equal((await begin()).output?.outcome, 'begun');
  // What cannot say how full it is takes nothing.
  quarantine.says = new Error('an invented failure');
  assert.deepEqual(await begin(), no('busy'));
});

test('upload: two uploads that fit only singly: the second is refused at begin [ST-P4-006]', async () => {
  quarantine.says = { free: 1000, size: 1000 };
  const refused = ok({ outcome: 'refused', reason: 'storage_full' });
  const begin = (who: Person, declared_size: number) =>
    call(who, 'begin', { practice: a1, declared_size });
  assert.deepEqual(await begin('biller', 1001), refused);
  const upload = await begun('biller', 600);
  assert.deepEqual(await begin('biller', 401), refused);
  // Those of another person of the firm count as well, and those of another firm do not.
  assert.deepEqual(await begin('colleague', 401), refused);
  await begun('elsewhere', 1000, b1);
  // What is here already is no more to wait for, and what is over is not either.
  await sent('biller', upload, 0, randomBytes(100));
  assert.deepEqual(await begin('colleague', 501), refused);
  server.sql(
    name,
    `UPDATE files.upload SET started_at = started_at - interval '25 hours' WHERE id = '${upload}'`,
  );
  await begun('colleague', 1000);
});

test('upload: a chunk or a completion past expires_at is refused, and the row is expired [ST-P4-007]', async () => {
  const late = async (): Promise<string> => {
    const upload = await begun('biller', 4);
    await sent('biller', upload, 0, Buffer.from('ab'));
    server.sql(
      name,
      `UPDATE files.upload SET started_at = started_at - interval '25 hours' WHERE id = '${upload}'`,
    );
    return upload;
  };
  const byChunk = await late();
  assert.deepEqual(await sent('biller', byChunk, 2, Buffer.from('cd')), ok({ outcome: 'expired' }));
  assert.deepEqual(stateOf(byChunk), ['expired', true, 2]);
  assert.deepEqual(await sent('biller', byChunk, 2, Buffer.from('cd')), no('not_found'));
  assert.equal(readFileSync(chunkFile(byChunk), 'latin1'), 'ab');

  const byEnd = await late();
  assert.deepEqual(await completed('biller', byEnd), ok({ outcome: 'expired' }));
  assert.deepEqual(stateOf(byEnd), ['expired', true, 2]);
  assert.deepEqual(lastEvent(), {
    action: 'file.received',
    outcome: 'done',
    practice: a1,
    type: 'upload',
    record: byEnd,
    detail: { outcome: 'expired' },
  });
  assert.deepEqual(await completed('biller', byEnd), no('not_found'));
  assert.deepEqual([rowsOf('received_file'), await store.list()], [[], []]);
});

test('receipt: the same bytes a second time, and two at once, make one receipt; another firm makes its own [FR-P4-006]', async () => {
  const bytes = randomBytes(1000);
  const file = await received('biller', bytes);
  const again = await brought('biller', bytes);
  const [first] = rowsOf('received_file');
  assert.deepEqual(
    await completed('biller', again),
    ok({
      outcome: 'duplicate',
      received_at: new Date(String(first?.received_at)).toISOString(),
      by: people.biller.account,
    }),
  );
  assert.deepEqual(stateOf(again), ['cancelled', true, 1000]);
  assert.deepEqual(lastEvent(), {
    action: 'file.received',
    outcome: 'done',
    practice: a1,
    type: 'upload',
    record: again,
    detail: { size: 1000, outcome: 'duplicate' },
  });
  assert.deepEqual(
    rowsOf('received_file').map(({ id }) => id),
    [file],
  );
  assert.equal(rowsOf('stored_object').length, 1);
  assert.equal((await store.list()).length, 1);
  assert.deepEqual(waiting(), []);

  // At once, by two people: one of the two is first.
  const others = randomBytes(1000);
  const [one, two] = [await brought('biller', others), await brought('colleague', others)];
  const answers = await Promise.all([completed('biller', one), completed('colleague', two)]);
  assert.deepEqual(answers.map(({ output }) => output?.outcome).sort(), ['duplicate', 'received']);
  assert.deepEqual([stateOf(one)[0], stateOf(two)[0]].sort(), ['cancelled', 'complete']);
  assert.equal(rowsOf('received_file_live_key').length, 2);
  assert.equal(rowsOf('received_file').length, 2);
  assert.equal((await store.list()).length, 2);
  assert.deepEqual(waiting(), []);

  const elsewhere = await completed('elsewhere', await brought('elsewhere', bytes, b1), 'x', b1);
  assert.equal(elsewhere.output?.outcome, 'received');
  assert.deepEqual(Object.keys(elsewhere.output).sort(), ['outcome', 'received_file']);
  assert.equal(rowsOf('received_file').length, 3);
});

test("receipt: the duplicate's time and sender are told to the holder of its practice and to nobody else [FR-P4-039]", async () => {
  const bytes = randomBytes(100);
  await received('biller', bytes);
  // Of the firm, and not of the practice for which the file came.
  assert.deepEqual(
    await completed('neighbour', await brought('neighbour', bytes, a2), 'x', a2),
    ok({ outcome: 'duplicate' }),
  );
  for (const [who, practice] of [
    ['colleague', a1],
    ['lead', a2],
  ] as const) {
    const { output } = await completed(who, await brought(who, bytes, practice), 'x', practice);
    assert.deepEqual([output?.outcome, output?.by], ['duplicate', people.biller.account], who);
    assert.equal(typeof output?.received_at, 'string');
  }
});

test('receipt: with the live key ended the same bytes are received again, linked to the earlier receipt [FR-P4-040]', async () => {
  const bytes = randomBytes(100);
  const receiptOf = (file: string): unknown =>
    rowsOf('received_file').find(({ id }) => id === file)?.receipt_id;
  const end = (): void => {
    server.sql(name, 'UPDATE files.received_file_live_key SET is_live = false');
  };
  const first = await received('biller', bytes);
  end();
  const second = await received('biller', bytes);
  end();
  const third = await received('biller', bytes);
  const earlier: Record<string, unknown> = fromPairs(
    rowsOf('received_file').map((row) => [row.id, row.earlier_receipt_id]),
  );
  assert.deepEqual(earlier, {
    [first]: null,
    [second]: receiptOf(first),
    [third]: receiptOf(second),
  });
});

test('receipt: the same bytes give two firms two live keys that differ [SR-P4-047]', async () => {
  const bytes = Buffer.from('an invented file');
  await received('biller', bytes);
  await received('elsewhere', bytes, b1);
  const byFirm: Record<string, unknown> = fromPairs(
    rowsOf('received_file_live_key').map((row) => [row.firm_id, row.content_hash]),
  );
  // That of the first firm is the vector of the purpose, whose key it holds here.
  assert.equal(
    byFirm[firmA],
    '\\x01e570205dd9a64e28d4bdd5b0578c37483d6ac8d9837cd6ebdb6512e06603333a',
  );
  assert.match(String(byFirm[firmB]), /^\\x01[0-9a-f]{64}$/);
  assert.notEqual(byFirm[firmB], byFirm[firmA]);
  // The trail outlives the file: it holds the same keyed hash, without its version.
  const inTrail = events().flatMap(({ hash }) => (hash === undefined ? [] : [hash]));
  assert.deepEqual(inTrail, [
    'e570205dd9a64e28d4bdd5b0578c37483d6ac8d9837cd6ebdb6512e06603333a',
    String(byFirm[firmB]).slice('\\x01'.length),
  ]);
  assert.ok(!inTrail.includes(sha256(bytes)));
  // The hash without a key stands on the file, where nobody compares it.
  assert.ok(!String(byFirm[firmA]).includes(sha256(bytes)));
});

test('receipt: with the keys port unavailable completion answers busy and the upload stays open [ST-P4-023]', async () => {
  const bytes = randomBytes(100);
  const upload = await brought('biller', bytes);
  const stays = async (): Promise<void> => {
    assert.deepEqual(await completed('biller', upload), no('busy'));
    assert.deepEqual(stateOf(upload), ['open', false, 100]);
    assert.ok(readFileSync(chunkFile(upload)).equals(bytes));
    assert.deepEqual(await store.list(), []);
    for (const table of ['received_file', 'received_file_live_key', 'stored_object']) {
      assert.deepEqual(rowsOf(table), [], table);
    }
  };
  hashKeys.refusal = 'unavailable';
  await stays();
  // The firm was not made at the key service: nobody can receive for it, and the log says so.
  hashKeys.refusal = 'not_found';
  await stays();
  assert.deepEqual(
    said().filter(({ code }) => code !== 'operation.refused'),
    [{ level: 'warn', code: 'upload.firm_without_keys', op: 'file.upload.complete' }],
  );
  hashKeys.refusal = null;
  keys.refusal = 'unavailable';
  await stays();
  keys.refusal = null;
  assert.equal((await completed('biller', upload)).output?.outcome, 'received');
});

test('receipt: with a list of accepted hashes a file off the list is not accepted and its chunks are gone [LD-F-8]', async () => {
  const bytes = randomBytes(100);
  const upload = await brought('biller', bytes);
  for (const acceptedHashes of [new Set([sha256(randomBytes(1))]), new Set<string>()]) {
    dispatch = dispatchWith({ acceptedHashes });
    const off = await brought('biller', bytes);
    assert.deepEqual(
      await completed('biller', off),
      ok({ outcome: 'not_accepted', reason: 'not_demonstration_file' }),
    );
    assert.deepEqual(stateOf(off), ['cancelled', true, 100]);
    assert.deepEqual(waiting(), [`${upload}.chunks`]);
    assert.deepEqual(await store.list(), []);
    assert.deepEqual([rowsOf('stored_object'), rowsOf('received_file_live_key')], [[], []]);
    assert.deepEqual(lastEvent(), {
      action: 'file.received',
      outcome: 'done',
      practice: a1,
      type: 'upload',
      record: off,
      detail: { size: 100, outcome: 'not_accepted' },
    });
  }
  dispatch = dispatchWith({ acceptedHashes: new Set([sha256(bytes)]) });
  assert.equal((await completed('biller', upload)).output?.outcome, 'received');
});

test('upload: chunks are under the quarantine directory and under no location of the store [SR-P4-020]', async () => {
  const bytes = randomBytes(100);
  const upload = await brought('biller', bytes);
  const everything = (): string[] =>
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
  assert.deepEqual(everything(), [chunkFile(upload)]);
  assert.ok(readFileSync(chunkFile(upload)).equals(bytes));
  await completed('biller', upload);
  const [object] = await store.list();
  assert.deepEqual(everything(), [join(folder, 'store', String(object))]);
});

test('upload: bytes that a chunk left without its row are written over, and never received [SR-P4-020]', async () => {
  const upload = await begun('biller', 4);
  // A chunk whose transaction was undone: at the start, and later.
  writeFileSync(chunkFile(upload), 'xxxxxxxx');
  await sent('biller', upload, 0, Buffer.from('ab'));
  await sent('biller', upload, 2, Buffer.from('cd'));
  assert.equal(readFileSync(chunkFile(upload), 'latin1'), 'abcdxxxx');
  await completed('biller', upload);
  const [row] = rowsOf('received_file');
  assert.deepEqual([row?.size, row?.content_hash], [4, `\\x${sha256(Buffer.from('abcd'))}`]);
  assert.equal((await opened(String(row?.object))).toString(), 'abcd');
});

test('upload: a file that is gone from the quarantine is told in the log, and the upload stays [SR-P4-020]', async () => {
  const upload = await brought('biller', Buffer.from('abcd'));
  const half = await begun('biller', 4);
  await sent('biller', half, 0, Buffer.from('ab'));
  // One is gone, and one is shorter than what its row says.
  rmSync(chunkFile(upload));
  writeFileSync(chunkFile(half), 'a');
  lines.length = 0;
  assert.deepEqual(await completed('biller', upload), no('busy'));
  assert.deepEqual(await sent('biller', half, 2, Buffer.from('cd')), no('busy'));
  assert.deepEqual([stateOf(upload)[0], stateOf(half)], ['open', ['open', false, 2]]);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(
    said().filter(({ code }) => code !== 'operation.refused'),
    [
      { level: 'warn', code: 'upload.quarantine_missing', op: 'file.upload.complete' },
      { level: 'warn', code: 'upload.quarantine_missing', op: 'file.upload.chunk' },
    ],
  );
  // What stands there under its name and is another file is not followed.
  const elsewhere = join(folder, 'elsewhere');
  writeFileSync(elsewhere, 'ab');
  rmSync(chunkFile(half));
  symlinkSync(elsewhere, chunkFile(half));
  assert.deepEqual(await sent('biller', half, 2, Buffer.from('cd')), no('failed'));
  assert.equal(readFileSync(elsewhere, 'latin1'), 'ab');
  writeFileSync(chunkFile(upload), 'abc');
  assert.deepEqual(await completed('biller', upload), no('busy'));
});

/** Runs with a rule that refuses the commit of each upload that has come to this state. */
async function uncommitted<T>(state: string, work: () => Promise<T>): Promise<T> {
  server.sql(
    name,
    `CREATE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'invented'; END $$;
     CREATE CONSTRAINT TRIGGER refuse AFTER UPDATE ON files.upload DEFERRABLE INITIALLY DEFERRED
       FOR EACH ROW WHEN (NEW.state = '${state}') EXECUTE FUNCTION public.refuse();`,
  );
  try {
    return await work();
  } finally {
    server.sql(name, 'DROP TRIGGER refuse ON files.upload; DROP FUNCTION public.refuse();');
  }
}
/** The lines but those of the dispatcher. */
const saidOfUploads = (): Record<string, unknown>[] =>
  said().filter(({ code }) => !String(code).startsWith('operation.'));

test('upload: a commit that fails leaves the chunks, and the same act sent again is done [FR-P4-030]', async () => {
  const bytes = randomBytes(100);
  const upload = await brought('biller', bytes);
  const failed = no('failed');
  assert.deepEqual(await uncommitted('complete', () => completed('biller', upload)), failed);
  assert.deepEqual(stateOf(upload), ['open', false, 100]);
  assert.ok(readFileSync(chunkFile(upload)).equals(bytes));
  assert.equal((await completed('biller', upload)).output?.outcome, 'received');
  assert.deepEqual(waiting(), []);

  // The same for each other end of an upload: a duplicate, a cancel and one too long.
  const again = await brought('biller', bytes);
  const cancel = () => call('biller', 'cancel', { practice: a1, upload: again });
  for (const ends of [() => completed('biller', again), cancel]) {
    assert.deepEqual(await uncommitted('cancelled', ends), failed);
    assert.deepEqual([stateOf(again)[0], waiting()], ['open', [`${again}.chunks`]]);
  }
  assert.equal((await completed('biller', again)).output?.outcome, 'duplicate');
  const long = await begun('biller', 3);
  await sent('biller', long, 0, Buffer.from('ab'));
  const tooMuch = () => sent('biller', long, 2, Buffer.from('cd'));
  assert.deepEqual(await uncommitted('cancelled', tooMuch), failed);
  assert.deepEqual(waiting(), [`${long}.chunks`]);
  assert.equal((await tooMuch()).output?.outcome, 'cancelled');
  assert.deepEqual(waiting(), []);
});

test('upload: a chunk file that cannot be removed changes no answer, and the log says so [SR-P4-020]', async () => {
  const upload = await brought('biller', randomBytes(100));
  // Its place is taken by a directory, once its bytes are in the store.
  dispatch = dispatchWith({
    store: {
      ...store,
      put: async (location, source) => {
        const put = await store.put(location, source);
        rmSync(chunkFile(upload));
        mkdirSync(chunkFile(upload));
        return put;
      },
    },
  });
  assert.equal((await completed('biller', upload)).output?.outcome, 'received');
  assert.equal(stateOf(upload)[0], 'complete');
  assert.deepEqual(said(), [
    { level: 'error', code: 'upload.chunk_file_not_removed', op: 'file.upload.complete' },
  ]);
});

test('receipt: a file that the database refuses leaves no sealed object in the store [FR-P4-050]', async () => {
  const bytes = randomBytes(100);
  const upload = await brought('biller', bytes);
  // The function has a rule of its table against it, and then the change after it has one.
  for (const [table, event] of [
    ['received_file', 'INSERT'],
    ['upload', 'UPDATE'],
  ] as const) {
    server.sql(
      name,
      `CREATE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'invented'; END $$;
       CREATE TRIGGER refuse BEFORE ${event} ON files.${table} FOR EACH ROW EXECUTE FUNCTION public.refuse();`,
    );
    try {
      assert.deepEqual(await completed('biller', upload), no('failed'));
      assert.deepEqual(await store.list(), [], table);
      dispatch = dispatchWith({
        store: { ...store, delete: () => Promise.reject(new Error('invented')) },
      });
      assert.deepEqual(await completed('biller', upload), no('failed'));
    } finally {
      server.sql(name, `DROP TRIGGER refuse ON files.${table}; DROP FUNCTION public.refuse();`);
    }
    // One that stays is told, and the act fails for what went wrong first.
    assert.deepEqual(saidOfUploads(), [
      { level: 'error', code: 'upload.object_not_removed', op: 'file.upload.complete' },
    ]);
    for (const location of await store.list()) await store.delete(location);
    dispatch = dispatchWith();
    lines.length = 0;
  }
  assert.equal((await completed('biller', upload)).output?.outcome, 'received');
});

test('upload: two begins at once that fit only singly: one of the two is refused [ST-P4-006]', async () => {
  quarantine.says = { free: 1000, size: 1000 };
  // Both have asked for the room before either may write its row.
  const begin = (who: Person) => call(who, 'begin', { practice: a1, declared_size: 600 });
  const answers = await db.inScope(tokenOf('lead'), async (tx) => {
    await tx.query('SELECT files.upload_bytes_awaited()');
    const both = [begin('biller'), begin('colleague')];
    const until = Date.now() + 4000;
    while (waitingForALock() !== 2) {
      assert.ok(Date.now() < until, 'the two do not wait');
      await setTimeout(20);
    }
    return both;
  });
  assert.ok(answers.opened);
  const outcomes = (await Promise.all(answers.value)).map(({ output }) => output?.outcome);
  assert.deepEqual(outcomes.sort(), ['begun', 'refused']);
  assert.equal(rowsOf('upload').length, 1);
  // Without a wait before them too.
  server.sql(name, 'DELETE FROM files.upload');
  const free = await Promise.all([begin('biller'), begin('colleague')]);
  assert.deepEqual(free.map(({ output }) => output?.outcome).sort(), ['begun', 'refused']);
});

test('upload: a store and a disk that fail for now are told as busy [ST-P4-023]', async () => {
  const upload = await brought('biller', randomBytes(100));
  const ofSystem = (code: string) => Object.assign(new Error('invented'), { code });
  for (const error of [
    new ObjectStoreError('io'),
    ofSystem('ENOSPC'),
    ofSystem('EDQUOT'),
    ofSystem('EIO'),
  ]) {
    lines.length = 0;
    dispatch = dispatchWith({ store: { ...store, put: () => Promise.reject(error) } });
    assert.deepEqual(await completed('biller', upload), no('busy'));
    assert.deepEqual(saidOfUploads(), [{ level: 'warn', code: 'upload.storage_unavailable' }]);
  }
  // Another error of the system is not one that waiting mends.
  dispatch = dispatchWith({
    store: { ...store, put: () => Promise.reject(ofSystem('EACCES')) },
  });
  assert.deepEqual(await completed('biller', upload), no('failed'));
  dispatch = dispatchWith();
  assert.equal((await completed('biller', upload)).output?.outcome, 'received');
});

/** Every job with its practices and its steps, as a superuser reads them. */
const queued = (): Row[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(json_build_object(
                'firm', j.firm_id, 'by', j.started_by, 'purpose', j.purpose, 'state', j.state,
                'practices', (SELECT string_agg(p.practice_id::text, ',') FROM identity.job_practice p WHERE p.job_id = j.id),
                'steps', (SELECT string_agg(concat_ws(' ', s.step_kind, s.class, s.runtime, s.subject_kind, s.subject_id,
                                                      s.priority, s.state, s.due_at <= clock_timestamp()), ',')
                            FROM queue.step s WHERE s.job_id = j.id)) ORDER BY j.id), '[]') FROM identity.job j`,
    ),
  ) as Row[];

test('receipt: a file that is received has the job of its check, and a duplicate has none [FR-P4-010, LD-F-19]', async () => {
  const bytes = randomBytes(60);
  const file = await received('lead', bytes, a2);
  const one = {
    firm: firmA,
    by: people.lead.account,
    purpose: 'file.check',
    state: 'queued',
    // Of the upload alone, though its user works for every practice of the firm.
    practices: a2,
    steps: `file.check reading node received_file ${file} 5 ready t`,
  };
  assert.deepEqual(queued(), [one]);
  assert.equal(
    (await completed('biller', await brought('biller', bytes))).output?.outcome,
    'duplicate',
  );
  assert.deepEqual(queued(), [one]);
});

test('receipt: the job of a check is for the practice of the upload, whichever else its user works for [FR-P4-010, LD-F-19]', async () => {
  const { account } = people.colleague;
  server.sql(
    name,
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ('${firmA}', '${account}', false, '${a2}', 'in_force')`,
  );
  try {
    await received('colleague', randomBytes(60), a2);
    await received('colleague', randomBytes(60), a1);
  } finally {
    server.sql(
      name,
      `DELETE FROM identity.practice_assignment WHERE account_id = '${account}' AND practice_id = '${a2}'`,
    );
  }
  assert.deepEqual(
    queued().map(({ practices }) => practices),
    [a2, a1],
  );
});

test('receipt: a file whose check cannot be queued is not received, and its upload can be completed again [FR-P4-010, LD-F-19]', async () => {
  const upload = await brought('biller', randomBytes(60));
  for (const [taken, table] of [
    [`DELETE FROM queue.step_kind WHERE code = 'file.check'`, 'bad_step'],
    [`UPDATE platform.operation SET permissions = '{}' WHERE name = 'file.check'`, 'not_allowed'],
  ] as const) {
    server.sql(name, taken);
    try {
      lines.length = 0;
      assert.deepEqual(await completed('biller', upload), no('failed'), table);
      assert.deepEqual(
        said().map(({ code }) => code),
        ['operation.failed'],
      );
      assert.deepEqual(stateOf(upload), ['open', false, 60]);
      for (const none of ['received_file', 'received_file_live_key', 'stored_object']) {
        assert.deepEqual(rowsOf(none), [], none);
      }
      assert.deepEqual(await store.list(), []);
      assert.deepEqual(queued(), []);
    } finally {
      await release();
    }
  }
  assert.equal((await completed('biller', upload)).output?.outcome, 'received');
  assert.equal(queued().length, 1);
});

test('receipt: the bytes of a refused file are received again [FR-P4-035, FR-P4-006]', async () => {
  const bytes = randomBytes(60);
  const file = await received('biller', bytes);
  // Under the scope of a step, which a superuser writes here.
  server.sql(
    name,
    `BEGIN;
     DO $$ BEGIN PERFORM platform.scope_write('${firmA}', '${people.biller.account}', 'job', 'person', false, '{${a1}}', '{}', '{}', NULL, 'file.check'); END $$;
     SET LOCAL ROLE rcm_job_normal;
     SELECT * FROM files.check_begin('${file}');
     SELECT * FROM files.check_refuse('${file}', 'failed_scan');
     COMMIT;`,
  );
  assert.deepEqual(rowsOf('received_file'), []);
  const again = await received('colleague', bytes);
  assert.deepEqual(
    rowsOf('received_file').map(({ id, earlier_receipt_id }) => [id, earlier_receipt_id]),
    [[again, null]],
  );
});

const seeded = 'Smith John EOB ../../x.pdf';

test('receipt: the name is stored as given, with path characters, and no location holds it [FR-P4-005]', async () => {
  for (const given of [seeded, ' ', '../../../etc/passwd', 'C:\\x\\y.pdf', 'x'.repeat(255)]) {
    const upload = await brought('biller', randomBytes(50));
    const answer = await completed('biller', upload, given);
    const file = answer.output?.received_file;
    assert.equal(rowsOf('received_file').find(({ id }) => id === file)?.file_name, given);
  }
  for (const { location } of rowsOf('stored_object')) {
    assert.match(String(location), /^[0-9a-f]{2}\/[0-9a-f-]{36}$/);
  }
  assert.equal((await store.list()).length, 5);
});

test('upload: a seeded name appears in no log line, error or event [SR-P4-028]', async () => {
  const bytes = randomBytes(50);
  // Received, a duplicate, refused by the gate, missing on the disk, without keys, and a
  // failure of the store, whose error is ours to tell.
  const upload = await brought('biller', bytes);
  const answers = [await completed('biller', upload, seeded)];
  answers.push(await completed('biller', upload, seeded));
  answers.push(await completed('biller', await brought('biller', bytes), seeded));
  dispatch = dispatchWith({ acceptedHashes: new Set() });
  answers.push(await completed('biller', await brought('biller', randomBytes(50)), seeded));
  dispatch = dispatchWith();
  const missing = await brought('biller', randomBytes(50));
  rmSync(chunkFile(missing));
  answers.push(await completed('biller', missing, seeded));
  hashKeys.refusal = 'not_found';
  answers.push(await completed('biller', await brought('biller', randomBytes(50)), seeded));
  hashKeys.refusal = null;
  dispatch = dispatchWith({
    store: { ...store, put: () => Promise.reject(new Error(`no place for ${seeded}`)) },
  });
  const failed = await brought('biller', randomBytes(50));
  answers.push(await completed('biller', failed, seeded));
  assert.deepEqual(
    answers.map(({ answer, output }) => output?.outcome ?? answer),
    ['received', 'not_found', 'duplicate', 'not_accepted', 'busy', 'busy', 'failed'],
  );
  assert.equal(rowsOf('received_file')[0]?.file_name, seeded);

  const paths = readdirSync(folder, { recursive: true }).map(String);
  const trail = server.sql(name, 'SELECT json_agg(e) FROM audit.event e');
  const told = [...lines, JSON.stringify(answers), trail, ...paths].join('\n');
  assert.ok(lines.length > 0);
  for (const part of ['Smith', 'John', 'EOB', 'x.pdf']) {
    assert.ok(!told.includes(part), part);
  }
  // Nor what the bytes were.
  for (const line of lines) assert.ok(!line.includes(sha256(bytes)));
});

test('upload: what does not fit the schema is refused by the name of its field [FR-P4-003, FR-P4-005]', async () => {
  const upload = await brought('biller', Buffer.from('abcd'));
  const wrong = (field: string) => ({ answer: 'invalid_input', fields: [field] });
  for (const file_name of ['', 'x'.repeat(256), 'half \ud83d a character', 'a\0b', 7, null]) {
    assert.deepEqual(
      await call('biller', 'complete', { practice: a1, upload, file_name }),
      wrong('file_name'),
      JSON.stringify(file_name),
    );
  }
  const chunkOf = (more: Record<string, unknown>) =>
    call('biller', 'chunk', { practice: a1, upload, offset: 4, bytes: 'YQ==', ...more });
  for (const bytes of [
    Uint8Array.of(1),
    '',
    'YQ',
    'YR==',
    'YQ= =',
    ' YQ==',
    'YQ==\n',
    '-_-_',
    'YQ==YQ==',
    base64(new Uint8Array(8 * MiB + 1)),
    base64(new Uint8Array(8 * MiB + 4)),
  ]) {
    assert.deepEqual(await chunkOf({ bytes }), wrong('bytes'));
  }
  for (const offset of [-1, 0.5, 209_715_200, '4']) {
    assert.deepEqual(await chunkOf({ offset }), wrong('offset'));
  }
  assert.deepEqual(await chunkOf({ upload: 'x' }), wrong('upload'));
  assert.deepEqual(await chunkOf({ practice: 'x' }), wrong('practice'));
  assert.equal((await chunkOf({ firm: firmA })).answer, 'invalid_input');
  assert.deepEqual(stateOf(upload), ['open', false, 4]);
});

test('upload: a chunk of 8 MiB is stored whole [FR-P4-030]', async () => {
  const bytes = randomBytes(8 * MiB);
  const upload = await brought('biller', bytes);
  assert.ok(readFileSync(chunkFile(upload)).equals(bytes));
});

test('upload: its user cancels an open upload, and no other [FR-P4-030]', async () => {
  const upload = await brought('biller', Buffer.from('abcd'));
  const cancel = (id: string, key = randomUUID()) =>
    call('biller', 'cancel', { practice: a1, upload: id }, key);
  const key = randomUUID();
  assert.deepEqual(await cancel(upload, key), ok({ outcome: 'cancelled' }));
  assert.deepEqual(stateOf(upload), ['cancelled', true, 4]);
  assert.deepEqual(waiting(), []);
  assert.deepEqual(lastEvent(), {
    action: 'file.upload.cancelled',
    outcome: 'done',
    practice: a1,
    type: 'upload',
    record: upload,
  });
  assert.deepEqual(await cancel(upload), no('not_found'));
  assert.equal((await cancel(upload, key)).answer, 'ok');

  const whole = await brought('biller', Buffer.from('abcd'));
  const once = randomUUID();
  const complete = () =>
    call('biller', 'complete', { practice: a1, upload: whole, file_name: 'x' }, once);
  const file = (await complete()).output?.received_file;
  assert.deepEqual(await cancel(whole), no('not_found'));
  assert.equal(stateOf(whole)[0], 'complete');
  // The same completion, sent again, is told what it made and makes nothing.
  assert.deepEqual(await complete(), {
    answer: 'ok',
    replayed: true,
    made: { outcome: 'received', received_file: file },
  });
  assert.equal(rowsOf('received_file').length, 1);
  const seen = await call('biller', 'view', { practice: a1, upload: whole });
  assert.deepEqual([seen.output?.state, seen.output?.received_file], ['complete', file]);
});

test('upload: every operation refuses a firm that is suspended, a person without the permission and another firm [SR-P4-021]', async () => {
  const upload = await brought('biller', Buffer.from('abcd'));
  const all = (practice: string): [string, unknown][] => [
    ['begin', { practice, declared_size: 1 }],
    ['chunk', { practice, upload, offset: 4, bytes: 'YQ==' }],
    ['view', { practice, upload }],
    ['complete', { practice, upload, file_name: 'x' }],
    ['cancel', { practice, upload }],
  ];
  for (const [who, practice, answer] of [
    ['suspended', c1, 'firm_state'],
    ['visitor', a1, 'refused'],
    // A practice that is not in the scope, of the same firm or another, is not there.
    ['neighbour', a1, 'not_found'],
    ['biller', b1, 'not_found'],
  ] as const) {
    for (const [operation, input] of all(practice)) {
      assert.deepEqual(await call(who, operation, input), no(answer), `${who} ${operation}`);
    }
  }
  // Who works for every practice of a firm names one of another firm: that one is not theirs
  // to name, and the upload of the first firm is not there.
  for (const [operation, input] of all(b1)) {
    if (operation === 'begin') continue;
    assert.deepEqual(await call('elsewhere', operation, input), no('not_found'), operation);
  }
  assert.notEqual(
    (await call('elsewhere', 'begin', { practice: a1, declared_size: 1 })).answer,
    'ok',
  );
  assert.deepEqual(stateOf(upload), ['open', false, 4]);
  assert.equal(rowsOf('upload').length, 1);
});

test('upload: the catalogue takes the operations with their actions [SR-P4-021, ADR-006]', () => {
  const registry = registryOf(basicPorts());
  const opensSome =
    '{"anyOf":["file.view","feeschedule.view","coverage.answer.open","playbook.view"]}';
  assert.deepEqual(
    Object.values(registry.operations).map(
      ({ name: of, kind, permission, callers, runsIn, idempotency, audit }) =>
        [
          of,
          kind,
          JSON.stringify(permission),
          callers.join(),
          runsIn.join(),
          idempotency,
          'action' in audit ? audit.action : audit.none,
        ].join(' '),
    ),
    [
      'file.upload.begin change "file.upload" session active client_key file.upload.begun',
      'file.upload.chunk change "file.upload" session active client_key upload_chunk',
      'file.upload.view read "file.upload" session active none file.upload.viewed',
      'file.upload.complete change "file.upload" session active client_key file.received',
      'file.upload.cancel change "file.upload" session active client_key file.upload.cancelled',
      'file.check change "file.upload" job active step_key file.checked',
      'file.read change "file.upload" job active step_key file.read',
      `document.open read ${opensSome} session active none document.opened`,
      `document.list read ${opensSome} session active none document.listed`,
      `page.image read ${opensSome} session active none page.viewed`,
      `page.keep system ${opensSome} machine active client_key page.image_kept`,
      'document.kind.decide change "file.classify.confirm" session active client_key document.kind.decided',
      'flag.view read "file.view" session active none flag_view',
      'flag.resolve change "file.classify.confirm" session active client_key flag.resolved',
      'retention.lengthen change "file.retention.manage" session active client_key retention.changed',
      'retention.list read "file.retention.manage" session active,suspended_contract,suspended_security none firm_settings_read',
      'retention.due read {"anyOf":["file.retention.manage","file.hold.manage"]} session active,suspended_contract,suspended_security none firm_settings_read',
      'hold.set change "file.hold.manage" session active,suspended_contract,suspended_security client_key hold.set',
      'hold.list read "file.hold.manage" session active,suspended_contract,suspended_security none hold.listed',
      'file.download.ticket change "file.download" session active client_key ticket.issued',
      'file.download.take change "file.download" session active client_key ticket.used',
      'file.download.send read "file.download" machine active none file.downloaded',
      'file.download.withhold system "file.download" machine active client_key integrity_failure',
      'part.remove change "file.remove" session active client_key part.removed',
      'part.restore change "file.remove" session active client_key part.restored',
      'removal.list read "file.remove" session active none removal.listed',
      'file.give_up change "file.remove" session active client_key file.given_up',
      'mask.mark change "file.classify.confirm" session active client_key mask.marked',
      'mask.confirm change "file.classify.confirm" session active client_key mask.confirmed',
      'mask.correct change "file.classify.confirm" session active client_key mask.corrected',
      'mask.enlarge change "file.classify.confirm" session active client_key mask.enlarged',
      'mask.view read "file.classify.confirm" session active none page.masks_viewed',
    ],
  );
  assert.deepEqual(
    fileActions.map(({ code, class: of, detailKeys }) => [code, of, detailKeys.join()]),
    [
      ['file.upload.begun', 'change', 'declared_size,outcome,replay'],
      ['file.upload.viewed', 'view', ''],
      ['file.received', 'change', 'size,outcome,hash_key_version,replay'],
      ['file.upload.cancelled', 'change', 'replay'],
      ['file.checked', 'change', 'kind,parts,pages'],
      ['file.refused', 'change', 'reason,size,cause,page'],
      ['file.check_failed', 'other', 'reason,attempt'],
      ['file.check_waiting', 'other', 'reason'],
      ['file.read', 'change', 'pages,words,proposals,turned,held,masks_moved,flags,layered'],
      ['file.read_failed', 'other', 'reason,attempt'],
      ['file.read_released', 'change', ''],
      ['document.opened', 'view', 'part,kind,restricted_kind'],
      ['document.listed', 'list', 'parts,count'],
      ['page.viewed', 'view', 'page,masked,from,restricted_kind'],
      ['page.image_kept', 'change', 'page,replay'],
      ['document.kind.decided', 'change', 'part,kind,state,was,restricted,replay'],
      ['flag.resolved', 'change', 'flag,decision,replay'],
      ['retention.changed', 'change', 'kind,years,was,lengthened,replay'],
      ['hold.set', 'change', 'scope,practice,part,replay'],
      ['hold.listed', 'list', 'practice,parts'],
      ['ticket.issued', 'change', 'part,outcome,cause,hash_short,replay'],
      ['ticket.used', 'change', 'part,outcome,cause,hash_short,replay'],
      ['file.downloaded', 'export', 'part,hash_short,reference,size'],
      ['integrity_failure', 'change', 'part,outcome,replay'],
      ['mask.marked', 'change', 'page,reason,whole_page,replaces,replay'],
      ['mask.confirmed', 'change', 'page,reason,whole_page,replaces,replay'],
      ['mask.corrected', 'change', 'page,reason,whole_page,replaces,replay'],
      ['mask.enlarged', 'change', 'page,reason,whole_page,replaces,replay'],
      ['page.masks_viewed', 'view', 'page'],
      ['part.removed', 'change', 'part,reason,state_before,file_unlive,replay'],
      ['part.restored', 'change', 'part,state,replay'],
      ['removal.listed', 'list', 'parts'],
      ['file.given_up', 'change', 'received_file,practice,reason,replay'],
    ],
  );
});
