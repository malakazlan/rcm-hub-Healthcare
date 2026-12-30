import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { openDatabase, type Database, type Transaction } from '@rcm/data';
import { directoryStore, type ObjectStore } from '@rcm/object-store';
import { startServer } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import * as exported from './index.ts';
import {
  fileService,
  FileServiceError,
  type FileService,
  type FileServiceReason,
  type KeyRefusal,
  type ObjectToStore,
  type Stored,
} from './index.ts';
import {
  a1,
  a2,
  b1,
  codeOf,
  firmA,
  firmB,
  firmsSql,
  insideOf,
  nowhere,
  people,
  type Person,
} from './test-support/firms.ts';
import { memoryKeys, type MemoryKeys } from './test-support/memory-keys.ts';

const server = startServer();
const roots: string[] = [];
let name: string;
let db: Database;
let inside: ReturnType<typeof insideOf>;
let root: string;
let store: ObjectStore;
let keys: MemoryKeys;
let files: FileService;
before(async () => {
  name = await productDatabase(server);
  server.sql(name, firmsSql);
  const pooler = await productPooler(server);
  db = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables,
    connections: 3,
  });
  inside = insideOf(db);
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rcm-objects-'));
  roots.push(root);
  store = directoryStore(root);
  keys = memoryKeys();
  files = fileService({ store, keys });
  server.sql(name, 'DELETE FROM files.stored_object');
});
after(async () => {
  for (const one of roots) rmSync(one, { recursive: true, force: true });
  await db.end();
  server.stop();
});

const user = { user: people.admin.account };
const owner = { type: 'received_file', id: nowhere };
const segment = 1_048_576;

/** Invented lines, no two alike, so that a piece of them is found wherever it is. */
function text(length: number): Buffer {
  let all = '';
  for (let line = 1; all.length < length; line += 1) {
    all += `line ${String(line)} of an invented page, ${String(line * 7919)}\n`;
  }
  return Buffer.from(all.slice(0, length), 'utf8');
}
async function* sourceOf(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield await Promise.resolve(bytes);
}
const storing = (
  who: Person,
  bytes: Uint8Array = text(100),
  more: Partial<ObjectToStore> = {},
): Promise<Stored> =>
  inside(who, (tx) =>
    files.storeObject(tx, { owner, practice: null, actor: user, ...more }, sourceOf(bytes)),
  );
/** The bytes that come out, and what they end in. */
async function read(
  source: AsyncIterable<Uint8Array>,
): Promise<{ bytes: Buffer; ended: FileServiceReason | null }> {
  const parts: Uint8Array[] = [];
  try {
    for await (const part of source) parts.push(part);
  } catch (error) {
    return { bytes: Buffer.concat(parts), ended: reasonOf(error) };
  }
  return { bytes: Buffer.concat(parts), ended: null };
}
/** The reason of an error of the package, which tells nothing else. */
function reasonOf(error: unknown): FileServiceReason {
  assert.ok(error instanceof FileServiceError, String(error));
  assert.deepEqual(Object.keys(error).sort(), ['name', 'reason']);
  assert.equal(error.cause, undefined);
  assert.doesNotMatch(error.message, /[0-9]/);
  return error.reason;
}
async function refused(work: Promise<unknown>): Promise<FileServiceReason> {
  try {
    await work;
  } catch (error) {
    return reasonOf(error);
  }
  return assert.fail('nothing was refused');
}
const opened = (
  who: Person,
  id: string,
): Promise<{ bytes: Buffer; ended: FileServiceReason | null }> =>
  inside(who, async (tx) => read(await files.openObject(tx, id, user)));
const checked = (who: Person, id: string): Promise<'ok' | 'withheld'> =>
  inside(who, (tx) => files.checkObject(tx, id, user));

/** Every file of the store, with its directory, as the disk has them. */
const onDisk = (): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
const pathOf = ({ location }: Stored): string => join(root, location);
/** The rows as the superuser reads them. */
const rows = (): Record<string, unknown>[] =>
  JSON.parse(
    server.sql(
      name,
      "SELECT coalesce(json_agg(t ORDER BY t.stored_at), '[]') FROM files.stored_object t",
    ),
  ) as Record<string, unknown>[];
const change = (set: string, { id }: Stored): void => {
  server.sql(name, `UPDATE files.stored_object SET ${set} WHERE id = '${id}'`);
};
function flip(stored: Stored, at: number): void {
  const bytes = readFileSync(pathOf(stored));
  bytes[at] = (bytes[at] ?? 0) ^ 1;
  writeFileSync(pathOf(stored), bytes);
}

test("sealed object: a scan of the store finds no clear byte, and the location is the server's [FR-P4-020]", async () => {
  const clear = text(segment + 5000);
  // A caller that says a location and a token of its own is not heard.
  const wanted = { location: `ab/${nowhere}`, objectToken: nowhere, id: nowhere };
  const stored = await storing('admin', clear, { practice: a1, ...wanted });
  const [row, ...others] = rows();
  assert.deepEqual(others, []);
  assert.deepEqual(row, {
    id: stored.id,
    firm_id: firmA,
    practice_id: a1,
    owner_type: 'received_file',
    owner_id: nowhere,
    object_token: stored.objectToken,
    size: stored.size,
    location: stored.location,
    content_hash: `\\x${createHash('sha256').update(clear).digest('hex')}`,
    key_reference: stored.keyReference,
    wrapped_by: 'practice_key',
    stored_at: row?.stored_at,
    last_checked_at: null,
    state: 'stored',
  });
  assert.equal(stored.size, 12 + 2 * 16 + segment + 5000);
  assert.deepEqual(Buffer.from(stored.contentHash), createHash('sha256').update(clear).digest());
  assert.match(stored.objectToken, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.notEqual(stored.objectToken, nowhere);
  assert.equal(stored.location, `${stored.objectToken.slice(0, 2)}/${stored.objectToken}`);

  // What is on the disk is that object alone, and no 16 bytes in a row of what was given.
  assert.deepEqual(onDisk(), [stored.objectToken]);
  const disk = readFileSync(pathOf(stored));
  assert.equal(disk.length, stored.size);
  const runs = (bytes: Buffer, step: number): Set<string> => {
    const all = new Set<string>();
    for (let at = 0; at + 16 <= bytes.length; at += step) {
      all.add(bytes.toString('latin1', at, at + 16));
    }
    return all;
  };
  const clearRuns = runs(clear, 1);
  // The search finds a piece where there is one, wherever it stands.
  assert.ok(clearRuns.size > segment / 2 && clearRuns.has(clear.toString('latin1', 777, 793)));
  assert.deepEqual(
    [...runs(disk, 1)].filter((run) => clearRuns.has(run)),
    [],
  );

  // An object of the firm is wrapped by the firm's key.
  await storing('admin', text(10));
  assert.deepEqual(
    rows().map((one) => [one.practice_id, one.wrapped_by]),
    [
      [a1, 'practice_key'],
      [null, 'firm_key'],
    ],
  );
  assert.deepEqual(Object.keys(exported).sort(), [
    'FileServiceError',
    'checkFile',
    'directoryQuarantine',
    'discardObject',
    'drawnPage',
    'fileActions',
    'fileCheckLimits',
    'fileOperations',
    'fileService',
    'keptPage',
    'keysNotConnected',
    'pageCache',
    'pageDrawLimits',
    'pageLayerLimits',
    'pageReadLimits',
    'placeNotKnown',
    'readPart',
    'removeLeftDrawings',
    'surveyLimits',
  ]);
});

test('sealed object: two objects of one practice have different keys and references [SR-P4-024]', async () => {
  const same = text(300);
  const [one, two] = [
    await storing('admin', same, { practice: a1 }),
    await storing('admin', same, { practice: a1 }),
  ];
  assert.notEqual(one.keyReference, two.keyReference);
  assert.notEqual(one.objectToken, two.objectToken);
  assert.notEqual(one.location, two.location);
  assert.deepEqual(
    keys.held.map(({ reference }) => reference),
    [one.keyReference, two.keyReference],
  );
  assert.equal(new Set(keys.held.map(({ key }) => Buffer.from(key).toString('hex'))).size, 2);
  assert.notDeepEqual(readFileSync(pathOf(one)), readFileSync(pathOf(two)));
});

test('sealed object: two objects stored at once are two [SR-P4-024]', async () => {
  const stored = await Promise.all([
    storing('admin', text(40), { owner: { type: 'part', id: a1 } }),
    storing('staff', text(50), { owner: { type: 'part', id: a2 } }),
  ]);
  assert.equal(new Set(stored.map(({ location }) => location)).size, 2);
  assert.equal(rows().length, 2);
  assert.deepEqual((await opened('admin', stored[0].id)).bytes, text(40));
  assert.deepEqual((await opened('admin', stored[1].id)).bytes, text(50));
});

test('sealed object: it is opened by who holds its firm and its practice, and unseen by others [NFR-ISO, FR-P4-020]', async () => {
  const [ofFirm, ofA1, ofA2, ofB] = [
    await storing('admin', text(segment + 7)),
    await storing('admin', text(20), { practice: a1 }),
    await storing('admin', text(30), { practice: a2 }),
    await storing('elsewhere', text(40), { practice: b1 }),
  ];
  const empty = await storing('admin', Buffer.alloc(0));
  const good = (length: number): unknown => ({ bytes: text(length), ended: null });
  assert.deepEqual(await opened('admin', ofFirm.id), good(segment + 7));
  assert.deepEqual(await opened('staff', ofFirm.id), good(segment + 7));
  assert.deepEqual(await opened('admin', ofA1.id), good(20));
  assert.deepEqual(await opened('staff', ofA1.id), good(20));
  // The one who holds every practice of the firm.
  assert.deepEqual(await opened('admin', ofA2.id), good(30));
  assert.deepEqual(await opened('elsewhere', ofB.id), good(40));
  assert.deepEqual(await opened('admin', empty.id), good(0));

  keys.requests.length = 0;
  for (const [who, id] of [
    ['elsewhere', ofFirm.id],
    ['elsewhere', ofA1.id],
    ['staff', ofA2.id],
    ['admin', ofB.id],
    ['admin', nowhere],
  ] as const) {
    assert.equal(await refused(opened(who, id)), 'not_found');
    assert.equal(await refused(checked(who, id)), 'not_found');
  }
  assert.deepEqual(keys.requests, [], 'a key was asked for a row that is not seen');
  assert.ok(rows().every((row) => row.last_checked_at === null && row.state === 'stored'));
});

test('sealed object: the key request carries every field, and an exchanged reference does not open [SR-P4-046]', async () => {
  const one = await storing('admin', text(60), { practice: a1 });
  const two = await storing('admin', text(70), { practice: a1, actor: { job: nowhere } });
  const ofFirm = await storing('admin', text(80));
  const ofOther = await storing('elsewhere', text(90), {
    actor: { user: people.elsewhere.account },
  });
  await opened('admin', one.id);
  await checked('admin', ofFirm.id);
  const actor = user;
  // Whole: no component is among them, because no caller can say one.
  assert.deepEqual(keys.requests, [
    {
      asked: 'new',
      named: { firm: firmA, practice: a1, objectToken: one.objectToken, actor, reason: 'write' },
    },
    {
      asked: 'new',
      named: {
        firm: firmA,
        practice: a1,
        objectToken: two.objectToken,
        actor: { job: nowhere },
        reason: 'write',
      },
    },
    {
      asked: 'new',
      named: {
        firm: firmA,
        practice: null,
        objectToken: ofFirm.objectToken,
        actor,
        reason: 'write',
      },
    },
    {
      asked: 'new',
      named: {
        firm: firmB,
        practice: null,
        objectToken: ofOther.objectToken,
        actor: { user: people.elsewhere.account },
        reason: 'write',
      },
    },
    {
      asked: 'open',
      named: {
        firm: firmA,
        practice: a1,
        objectToken: one.objectToken,
        actor,
        reason: 'read',
        reference: one.keyReference,
      },
    },
    {
      asked: 'open',
      named: {
        firm: firmA,
        practice: null,
        objectToken: ofFirm.objectToken,
        actor,
        reason: 'read',
        reference: ofFirm.keyReference,
      },
    },
  ]);

  /** Each row names the key of the other, and with `back` its own again. */
  const exchange = (left: Stored, right: Stored, back = false): void => {
    const [first, second] = back ? [left, right] : [right, left];
    change(`key_reference = '${randomUUID()}'`, left);
    change(`key_reference = '${second.keyReference}'`, right);
    change(`key_reference = '${first.keyReference}'`, left);
  };
  const nothing = Buffer.alloc(0);
  // Of two firms, and of the firm and a practice: the key service gives neither key.
  exchange(ofFirm, ofOther);
  assert.equal(await refused(opened('admin', ofFirm.id)), 'not_found');
  assert.equal(await refused(opened('elsewhere', ofOther.id)), 'not_found');
  exchange(ofFirm, ofOther, true);
  exchange(ofFirm, one);
  assert.equal(await refused(opened('admin', ofFirm.id)), 'not_found');
  assert.equal(await refused(opened('admin', one.id)), 'not_found');
  exchange(ofFirm, one, true);
  assert.equal((await opened('admin', one.id)).ended, null);
  // Of one practice: the key is given, and opens nothing.
  exchange(one, two);
  assert.deepEqual(await opened('admin', one.id), { bytes: nothing, ended: 'integrity' });
  assert.deepEqual(await opened('admin', two.id), { bytes: nothing, ended: 'integrity' });
});

test('sealed object: bytes put in the place of another object do not open [SR-P4-046]', async () => {
  const [mine, theirs] = [await storing('admin', text(60)), await storing('elsewhere', text(60))];
  copyFileSync(pathOf(theirs), pathOf(mine));
  // Even when the row of the first is made to name all that is of the second.
  assert.deepEqual(await opened('admin', mine.id), { bytes: Buffer.alloc(0), ended: 'integrity' });
  const held = keys.held.find(({ reference }) => reference === mine.keyReference);
  const other = keys.held.find(({ reference }) => reference === theirs.keyReference);
  assert.ok(held && other);
  held.key = other.key;
  assert.deepEqual(await opened('admin', mine.id), { bytes: Buffer.alloc(0), ended: 'integrity' });
});

test('sealed object: a changed byte is found at the next open, and the object is withheld [FR-P4-081]', async () => {
  // ST-P4-016: bytes that do not match are not shown.
  const clear = text(2 * segment + 100);
  const stored = await storing('admin', clear, { practice: a1 });
  flip(stored, 12 + segment + 16 + 500);
  const { bytes, ended } = await opened('admin', stored.id);
  assert.equal(ended, 'integrity');
  assert.ok(bytes.equals(clear.subarray(0, segment)), 'more than the sound segment came out');
  // An open marks nothing: a check does.
  assert.equal(rows()[0]?.state, 'stored');
  assert.equal(await checked('staff', stored.id), 'withheld');
  assert.equal(rows()[0]?.state, 'withheld');

  keys.requests.length = 0;
  assert.equal(await refused(opened('admin', stored.id)), 'withheld');
  assert.equal(await checked('admin', stored.id), 'withheld');
  assert.deepEqual(keys.requests, [], 'a key was asked for an object that is withheld');
  // Nor is it given again when its bytes are right again: that is a restore, and no read.
  flip(stored, 12 + segment + 16 + 500);
  assert.equal(await refused(opened('admin', stored.id)), 'withheld');
});

test('sealed object: a wrong header, a cut and a wrong hash are found too [FR-P4-081, ST-P4-016]', async () => {
  const header = await storing('admin', text(100));
  flip(header, 0);
  const cut = await storing('admin', text(100));
  writeFileSync(pathOf(cut), readFileSync(pathOf(cut)).subarray(0, -1));
  const cutAtBorder = await storing('admin', text(segment + 1));
  writeFileSync(
    pathOf(cutAtBorder),
    readFileSync(pathOf(cutAtBorder)).subarray(0, 12 + segment + 16),
  );
  for (const stored of [header, cut, cutAtBorder]) {
    assert.deepEqual(await opened('admin', stored.id), {
      bytes: Buffer.alloc(0),
      ended: 'integrity',
    });
    assert.equal(await checked('admin', stored.id), 'withheld');
  }
  // The hash is the second wall: every tag is right here, and the object is not the one stored.
  const hash = await storing('admin', text(100));
  change(`content_hash = sha256('another')`, hash);
  assert.deepEqual(await opened('admin', hash.id), { bytes: text(100), ended: 'integrity' });
  assert.equal(await checked('admin', hash.id), 'withheld');
  assert.ok(
    rows().every(
      ({ state, last_checked_at }) =>
        `${String(state)} ${String(last_checked_at)}` === 'withheld null',
    ),
  );
});

test('sealed object: a check of a sound object says when it was [FR-P4-081]', async () => {
  const stored = await storing('admin', text(segment + 3));
  const other = await storing('admin', text(3));
  const isRecent = (): string =>
    server.sql(
      name,
      `SELECT string_agg((last_checked_at > stored_at AND last_checked_at <= clock_timestamp())::text, ',' ORDER BY stored_at)
         FROM files.stored_object`,
    );
  assert.equal(await checked('staff', stored.id), 'ok');
  assert.deepEqual(
    rows().map((row) => [row.id, row.state, row.last_checked_at === null]),
    [
      [stored.id, 'stored', false],
      [other.id, 'stored', true],
    ],
  );
  assert.equal(isRecent(), 'true');
  assert.deepEqual(await opened('admin', stored.id), { bytes: text(segment + 3), ended: null });

  // Withheld by another while this one read: the answer is not that it is sound.
  const { openKey } = keys;
  keys.openKey = (named) => {
    change("state = 'withheld'", other);
    return openKey(named);
  };
  assert.equal(await checked('admin', other.id), 'withheld');
  assert.equal(rows().find(({ id }) => id === other.id)?.last_checked_at, null);
});

test('sealed object: a check locks its row in the one order, so one transaction checks one object [ADR-055]', async () => {
  const [one, two] = [await storing('admin', text(10)), await storing('admin', text(20))];
  const untouched = rows();
  const checkedAfter = (table: string, id: string): Promise<unknown> =>
    inside('admin', async (tx) => {
      await tx.takeLocks([{ table, ids: [id] }]);
      return files.checkObject(tx, two.id, user);
    });
  // No row of a job is there to lock: the place of its table is taken all the same.
  server.sql(name, 'GRANT SELECT, UPDATE ON identity.job TO rcm_application');
  try {
    await assert.rejects(checkedAfter('identity.job', nowhere), {
      message: /^files\.stored_object is asked after the last place/,
    });
  } finally {
    server.sql(name, 'REVOKE SELECT, UPDATE ON identity.job FROM rcm_application');
  }
  await assert.rejects(checkedAfter('files.stored_object', one.id), {
    message: /^files\.stored_object is asked a second time for other rows/,
  });
  await assert.rejects(
    inside('admin', async (tx) => {
      await files.checkObject(tx, one.id, user);
      return files.checkObject(tx, two.id, user);
    }),
    { message: /^files\.stored_object is asked a second time for other rows/ },
  );
  assert.deepEqual(rows(), untouched);
  // A row that is held already may be checked.
  assert.equal(await checkedAfter('files.stored_object', two.id), 'ok');
});

test('sealed object: one that is gone from the store is lost, and its row stays as it is [FR-P4-020]', async () => {
  const stored = await storing('admin', text(100));
  const row = rows();
  rmSync(pathOf(stored));
  assert.deepEqual(await opened('admin', stored.id), { bytes: Buffer.alloc(0), ended: 'lost' });
  assert.equal(await refused(checked('admin', stored.id)), 'lost');
  assert.deepEqual(rows(), row);
});

test('sealed object: without the key nothing is written and nothing opens [SR-P4-044, SR-P4-046]', async () => {
  const stored = await storing('admin', text(100));
  const before = [rows(), onDisk()];
  const expected: Record<
    KeyRefusal['reason'],
    [store: FileServiceReason, open: FileServiceReason]
  > = {
    unavailable: ['keys_unavailable', 'keys_unavailable'],
    not_allowed: ['keys_unavailable', 'keys_unavailable'],
    bad_request: ['keys_unavailable', 'keys_unavailable'],
    not_found: ['defect', 'not_found'],
    destroyed: ['defect', 'not_found'],
    exists: ['defect', 'defect'],
  };
  const unread = (async function* () {
    yield await Promise.resolve(assert.fail('the source was read'));
  })();
  for (const [reason, [atStore, atOpen]] of Object.entries(expected)) {
    keys.refusal = reason as KeyRefusal['reason'];
    const store = inside('admin', (tx) =>
      files.storeObject(tx, { owner, practice: null, actor: user }, unread),
    );
    assert.equal(await refused(store), atStore, reason);
    assert.equal(await refused(opened('admin', stored.id)), atOpen, reason);
    assert.equal(await refused(checked('admin', stored.id)), atOpen, reason);
  }
  assert.deepEqual([rows(), onDisk()], before);
});

test('sealed object: a row that is refused leaves no object [FR-P4-020]', async () => {
  const told = (who: Person, more: Partial<ObjectToStore>): Promise<string> =>
    codeOf(storing(who, text(100), more));
  assert.equal(
    await told('admin', { owner: { type: 'ab', id: nowhere } }),
    '23514 stored_object_owner_type',
  );
  // A practice of another firm, one that is nowhere, and one the scope lacks.
  assert.equal(await told('admin', { practice: b1 }), '23503 stored_object_practice');
  assert.equal(await told('admin', { practice: nowhere }), '23503 stored_object_practice');
  assert.equal(await told('staff', { practice: a2 }), '42501');
  assert.deepEqual([rows(), onDisk()], [[], []]);

  // The error of the row is the one that is told, also when the object cannot be removed.
  files = fileService({
    store: { ...store, delete: () => Promise.reject(new Error('the store failed')) },
    keys,
  });
  assert.equal(await told('staff', { practice: a2 }), '42501');
});

test('sealed object: a source that is too long or fails leaves no row and no object [FR-P4-020]', async () => {
  const chunk = new Uint8Array(segment);
  const long = (async function* () {
    for (let n = 0; n < 200; n += 1) yield await Promise.resolve(chunk);
    yield Uint8Array.of(1);
  })();
  const error = new Error('the source ended');
  const failing = (async function* () {
    yield await Promise.resolve(chunk);
    throw error;
  })();
  const from = (source: AsyncIterable<Uint8Array>): Promise<Stored> =>
    inside('admin', (tx) => files.storeObject(tx, { owner, practice: null, actor: user }, source));
  assert.equal(await refused(from(long)), 'too_large');
  await assert.rejects(from(failing), (thrown) => thrown === error);
  assert.deepEqual([rows(), onDisk()], [[], []]);
  assert.ok(keys.given.length === 2 && keys.given.every((key) => key.every((byte) => byte === 0)));
});

test('sealed object: a store that fails is told apart from an object that is lost [ADR-029]', async () => {
  const stored = await storing('admin', text(100));
  rmSync(pathOf(stored));
  mkdirSync(pathOf(stored));
  assert.deepEqual(await opened('admin', stored.id), {
    bytes: Buffer.alloc(0),
    ended: 'store_unavailable',
  });
  assert.equal(await refused(checked('admin', stored.id)), 'store_unavailable');
  assert.equal(rows()[0]?.state, 'stored');
  // A row whose location no store of ours gave is a defect, and never a path.
  files = fileService({ store: { ...store, get: () => store.get('../x') }, keys });
  assert.equal(await refused(opened('admin', stored.id)), 'defect');

  files = fileService({ store, keys });
  rmSync(root, { recursive: true });
  assert.equal(await refused(storing('admin')), 'store_unavailable');
  assert.equal(rows().length, 1);
});

test('sealed object: the bytes of a key that was given are zero as soon as they are used [NFR-KEY-09]', async () => {
  const stored = await storing('admin', text(100));
  await inside('admin', async (tx) => {
    // Also when nobody ever reads what was opened.
    await files.openObject(tx, stored.id, user);
  });
  assert.equal(await checked('admin', stored.id), 'ok');
  files = fileService({
    store,
    keys: { ...keys, newKey: () => Promise.resolve({ ok: true, reference: nowhere, key: short }) },
  });
  const short = new Uint8Array(31).fill(7);
  assert.equal(await refused(storing('admin')), 'defect');
  assert.equal(keys.given.length, 3);
  for (const key of [...keys.given, short]) assert.ok(key.every((byte) => byte === 0));
  assert.ok(keys.held.every(({ key }) => key.some((byte) => byte !== 0)));
});

test('sealed object: an act that is undone leaves bytes that no row names and nothing opens [ADR-029]', async () => {
  const undo = new Error('undone');
  let stored: Stored | undefined;
  await assert.rejects(
    inside('admin', async (tx: Transaction) => {
      stored = await files.storeObject(
        tx,
        { owner, practice: null, actor: user },
        sourceOf(text(100)),
      );
      // Seen by the act itself, so that its owner can be written after it.
      assert.deepEqual((await read(await files.openObject(tx, stored.id, user))).bytes, text(100));
      throw undo;
    }),
    (thrown) => thrown === undo,
  );
  assert.ok(stored);
  assert.deepEqual(rows(), []);
  assert.deepEqual(onDisk(), [stored.objectToken]);
  assert.equal(await refused(opened('admin', stored.id)), 'not_found');
});
