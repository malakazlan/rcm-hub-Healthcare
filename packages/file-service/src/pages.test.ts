import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { catalogue, rows, stepKindList, stepKindRows, stepKinds } from '@rcm/catalogue';
import { openDatabase, type Database } from '@rcm/data';
import { dispatcher, unrecordedTo, type Dispatcher, type Result } from '@rcm/dispatcher';
import { createLogger } from '@rcm/logger';
import { directoryStore } from '@rcm/object-store';
import type { Outcome } from '@rcm/sandbox';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import { encodedPage } from './encode-page.ts';
import { drawnPage, fileActions, fileOperations, fileService, pageCache } from './index.ts';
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
type Answer = Result & { output?: Row };
const server = startServer();
const folder = mkdtempSync(join(tmpdir(), 'rcm-pages-'));
const [storeRoot, cacheRoot, quarantineRoot] = ['store', 'cache', 'quarantine'].map((one) =>
  join(folder, one),
) as [string, string, string];
for (const path of [storeRoot, cacheRoot, quarantineRoot]) mkdirSync(path);
const store = directoryStore(storeRoot);
const keys = memoryKeys();
const cache = pageCache({ directory: cacheRoot, bytes: 10_000 });
let name: string;
let db: Database;
let dispatch: Dispatcher['dispatch'];
const lines: string[] = [];
const logger = createLogger({ service: 'test', build: 'dev' }, (line) => void lines.push(line));

before(async () => {
  const ports = {
    ...{ store, keys, logger, acceptedHashes: null, hashKeys: memoryHashKeys() },
    quarantine: testQuarantine(quarantineRoot),
    whereFrom: () => 'us' as const,
    pages: {
      ...{ cache, sandboxRoot: folder, child: { program: [''], code: [] } },
      sandbox: { run: () => assert.fail('an operation draws nothing') },
    },
  };
  const registry = catalogue(fileOperations(ports), fileActions);
  assert.ok(registry.ok);
  name = await productDatabase(server);
  server.sql(name, documentsSql);
  const known = tables.map((table) => table.name);
  const steps = stepKindRows(stepKindList(stepKinds, known));
  await bringRows(server, name, { ...rows(registry), stepKinds: steps });
  const pooler = await productPooler(server);
  db = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    ...{ tables, connections: 3 },
    onUnrecorded: unrecordedTo(logger),
  });
  ({ dispatch } = dispatcher({ registry, database: db, logger }));
});
beforeEach(async () => {
  lines.length = 0;
  keys.refusal = null;
  await cache.clear();
});
after(async () => {
  await db.end();
  rmSync(folder, { recursive: true, force: true });
  server.stop();
});

const asked = (sql: string): Row[] =>
  JSON.parse(server.sql(name, `SELECT coalesce(json_agg(t), '[]') FROM (${sql}) t`)) as Row[];
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** A page of a document, of 850 by 1100 points; masked as a whole where it says so. */
function newPage(wanted: WantedPart = {}, isMasked = false): string {
  const { sql, receipt } = newPart(wanted);
  const [firm, page] = [wanted.firm ?? firmA, randomUUID()];
  server.sql(
    name,
    `${sql};
     INSERT INTO files.page (id, firm_id, practice_id, part_id, file_page_number, part_page_number,
                             width, height, drawing_version, mask_state)
     SELECT '${page}', firm_id, practice_id, id, 1, 1, 850, 1100, 'pd1-pdfium7000-pil13.0.0',
            '${isMasked ? 'in_force' : 'none'}'
       FROM files.part WHERE receipt_id = '${receipt}';
     ${isMasked ? maskOf(page, firm, 'in_force') : ''}`,
  );
  return page;
}
const maskOf = (page: string, firm: string, state: string): string =>
  `INSERT INTO files.page_mask (firm_id, practice_id, page_id, whole_page, area, reason, proposed_by_code, marked_by, state)
   SELECT firm_id, practice_id, id, true, NULL, 'cheque', false,
          (SELECT id FROM identity.account WHERE firm_id = '${firm}' LIMIT 1), '${state}'
     FROM files.page WHERE id = '${page}';`;

const opened = async (who: Reader, page: string): Promise<Row[]> => {
  const result = await db.inScope(readerToken(who), ({ query }) =>
    query<Row>('SELECT * FROM files.page_open($1)', [page]),
  );
  assert.ok(result.opened);
  return result.value;
};
/** Puts an image into the store as one of this record. */
const imageOf = async (
  owner: { type: 'page' | 'part'; id: string },
  practice: string | null = a1,
  who: Reader = 'ordinary',
): Promise<string> => {
  const actor = { user: readers[who].account };
  const stored = await db.inScope(readerToken(who), (tx) =>
    fileService({ store, keys }).storeObject(
      tx,
      { owner, practice, actor },
      Readable.from([randomBytes(20)]),
    ),
  );
  assert.ok(stored.opened);
  return stored.value.id;
};
/** The hash of the clear bytes of an object, in hexadecimal letters. */
const hashOfObject = (object: string): string =>
  server.sql(
    name,
    `SELECT encode(content_hash, 'hex') FROM files.stored_object WHERE id = '${object}'`,
  );
const keepIn = (
  who: Reader,
  page: string,
  version: number,
  object: string,
  hash = hashOfObject(object) || '07'.repeat(32),
) =>
  db.inScope(readerToken(who), ({ query }) =>
    query<{ version: number }>('SELECT files.page_keep_masked($1, $2, $3, $4) AS version', [
      ...[page, version, object, Buffer.from(hash, 'hex')],
    ]),
  );
const isNotReady = (error: unknown): boolean => (error as { code?: unknown }).code === '55000';

test('page_open: a page is told to who sees its document, with its masks in force and whether the caller decides them [FR-P4-142, SR-P4-029]', async () => {
  const page = newPage();
  server.sql(name, maskOf(page, firmA, 'proposed'));
  const [row] = await opened('ordinary', page);
  assert.deepEqual(
    [row?.practice_id, row?.width, row?.height, row?.version, row?.masks, row?.may_confirm],
    [a1, 850, 1100, 1, [], true],
  );
  assert.equal((await opened('manager', page))[0]?.may_confirm, false);
  server.sql(name, maskOf(page, firmA, 'in_force'));
  const [{ id } = {}] = asked(
    `SELECT id FROM files.page_mask WHERE page_id = '${page}' AND state = 'in_force'`,
  );
  assert.deepEqual((await opened('ordinary', page))[0]?.masks, [
    { id, whole_page: true, area: null },
  ]);
  // Another practice, another firm, and one who opens other kinds alone.
  for (const who of ['neighbour', 'stranger', 'administrator', 'pricing', 'answers'] as const) {
    assert.deepEqual(await opened(who, page), [], who);
  }
});

test('page_open: a page of a restricted document, of the firm or of another firm shows as its document does [FR-P4-130, FR-P4-131, LD-F-49]', async () => {
  const contract = newPage({ kind: 'fee_schedule' });
  const manual = newPage({ practice: null, kind: 'insurer_reference_document' });
  const foreign = newPage({ firm: firmB, practice: b1 });
  const seen = async (page: string): Promise<string[]> => {
    const all = Object.keys(readers) as Reader[];
    const found = await Promise.all(all.map(async (who) => (await opened(who, page)).length));
    return all.filter((_, at) => found[at] === 1);
  };
  for (const page of [contract, manual, foreign]) {
    const [{ part } = {}] = asked(`SELECT part_id AS part FROM files.page WHERE id = '${page}'`);
    const ofDocument = async (who: Reader): Promise<boolean> => {
      const result = await db.inScope(readerToken(who), ({ query }) =>
        query('SELECT * FROM files.part_open($1)', [part]),
      );
      return result.opened && result.value.length === 1;
    };
    const who = await seen(page);
    const all = Object.keys(readers) as Reader[];
    const ofPart = await Promise.all(all.map(ofDocument));
    assert.deepEqual(
      who,
      all.filter((_, at) => ofPart[at]),
    );
    assert.ok(who.length > 0);
  }
  assert.equal((await seen(contract)).includes('manager'), false);
  assert.equal((await seen(contract)).includes('pricing'), true);
  assert.deepEqual(await opened('ordinary', foreign), []);
  // One of another firm as a whole, where no practice stands between.
  const kind = 'insurer_reference_document';
  const manualOfAnother = newPage({ firm: firmB, practice: null, kind });
  assert.deepEqual(await seen(manualOfAnother), ['stranger', 'foreign']);
  assert.deepEqual([readers.stranger.firm, readers.foreign.firm], [firmB, firmB]);
});

test('page_keep_masked: an image is kept once, for the version that was drawn, of a masked page and when it is its own [FR-P4-144, SR-P4-029]', async () => {
  const page = newPage({}, true);
  const own = { type: 'page', id: page } as const;
  const object = await imageOf(own);
  const rowOf = (of: string): Row | undefined =>
    asked(
      `SELECT masked_image AS image, encode(image_hash, 'hex') AS hash, version FROM files.page WHERE id = '${of}'`,
    )[0];
  const nothing = { image: null, hash: null, version: 1 };
  // Drawn from an older version, or from none.
  for (const version of [0, 2]) {
    await assert.rejects(keepIn('ordinary', page, version, object), isNotReady);
  }
  // Of another page, of a document, of the page under another practice, and of nothing.
  const wrong = [
    await imageOf({ type: 'page', id: newPage({}, true) }),
    await imageOf({ type: 'part', id: page }),
    await imageOf(own, a2, 'neighbour'),
    randomUUID(),
  ];
  for (const other of wrong) {
    await assert.rejects(keepIn('ordinary', page, 1, other), isNotReady);
  }
  // Of the page, in the store of another firm.
  const manual = newPage({ practice: null, kind: 'insurer_reference_document' }, true);
  const ofAnother = await imageOf({ type: 'page', id: manual }, null, 'stranger');
  await assert.rejects(keepIn('librarian', manual, 1, ofAnother), isNotReady);
  // By one who works for every practice, and does not see the documents of the firm.
  const ofManual = await imageOf({ type: 'page', id: manual }, null, 'keeper');
  await assert.rejects(keepIn('manager', manual, 1, ofManual), isNotReady);
  // By those who do not see the page, for one that is not there and for one without a mask.
  for (const who of ['neighbour', 'stranger', 'pricing'] as const) {
    await assert.rejects(keepIn(who, page, 1, object), isNotReady);
  }
  const bare = newPage();
  const ofBare = await imageOf({ type: 'page', id: bare });
  await assert.rejects(keepIn('ordinary', bare, 1, ofBare), isNotReady);
  await assert.rejects(keepIn('ordinary', randomUUID(), 1, object), isNotReady);
  assert.deepEqual([rowOf(page), rowOf(bare)], [nothing, nothing]);

  const kept = await keepIn('ordinary', page, 1, object);
  assert.deepEqual(kept, { opened: true, value: [{ version: 2 }] });
  assert.deepEqual(rowOf(page), { image: object, hash: hashOfObject(object), version: 2 });
  // And not a second time, in either version.
  const second = await imageOf(own);
  for (const version of [1, 2]) {
    await assert.rejects(keepIn('ordinary', page, version, second), isNotReady);
  }
  assert.equal(rowOf(page)?.image, object);
});

const call = (called: string, input: unknown, who: Reader = 'ordinary'): Promise<Answer> =>
  dispatch({
    ...{ name: called, caller: called === 'page.keep' ? 'machine' : 'session', input },
    ...{ token: readerToken(who), key: randomUUID() },
    origin: { sourceAddress: '203.0.113.7' },
  }) as Promise<Answer>;
const objectsInStore = (): number =>
  readdirSync(storeRoot, { recursive: true, withFileTypes: true }).filter((one) => one.isFile())
    .length;

test('page_keep_masked: a withheld object, and a hash that is not that of the object, are refused [FR-P4-144, FR-P4-081]', async () => {
  const page = newPage({}, true);
  const object = await imageOf({ type: 'page', id: page });
  const set = (state: string): string =>
    server.sql(name, `UPDATE files.stored_object SET state = '${state}' WHERE id = '${object}'`);
  await assert.rejects(keepIn('ordinary', page, 1, object, '07'.repeat(32)), isNotReady);
  set('withheld');
  await assert.rejects(keepIn('ordinary', page, 1, object), isNotReady);
  set('stored');
  assert.deepEqual(await keepIn('ordinary', page, 1, object), {
    ...{ opened: true, value: [{ version: 2 }] },
  });
});

test('page_open: a document that is marked as restricted, whatever its kind, is told to those of its mark alone [FR-P4-130, LD-F-49]', async () => {
  const page = newPage({ kind: 'denial_letter', restricted: 'fee_schedule' });
  for (const who of ['ordinary', 'manager'] as const) {
    assert.deepEqual(await opened(who, page), [], who);
  }
  assert.equal((await opened('pricing', page))[0]?.restricted_kind, 'fee_schedule');
});

test('page_open: a document that is held for card data is told to those who mask it, and to nobody else [FR-P4-142, FR-P4-145]', async () => {
  const page = newPage();
  const because = (reason: string): string =>
    server.sql(
      name,
      `UPDATE files.part SET state = 'held', reason = '${reason}'
        WHERE id = (SELECT part_id FROM files.page WHERE id = '${page}')`,
    );
  because('card_data');
  assert.equal((await opened('ordinary', page))[0]?.may_confirm, true);
  assert.deepEqual(await opened('manager', page), []);
  because('failed_later_scan');
  assert.deepEqual(await opened('ordinary', page), []);
});

test('page_open: a scope that is not of a member of the staff is told of no page [SR-P4-029, FR-P4-142]', () => {
  const page = newPage();
  const seenBy = (kind: string): string =>
    server.sql(
      name,
      `BEGIN;
       DO $$ BEGIN PERFORM platform.scope_write('${firmA}', '${readers.ordinary.account}', '${kind}', 'person',
         true, '{}', '{file.view}', '{firm}', ${['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL'}, 'sample.run'); END $$;
       SET LOCAL ROLE rcm_application;
       SELECT count(*) FROM files.page_open('${page}');
       ROLLBACK;`,
    );
  assert.equal(seenBy('staff'), '1');
  for (const kind of ['portal', 'operator', 'job', 'platform', 'link']) {
    assert.equal(seenBy(kind), '0', kind);
  }
});

test('drawnPage: other work goes on while a large picture is made into its PNG [FR-P4-082, NFR-PERF]', async () => {
  const [width, height] = [5000, 5000];
  // Two tones, which take the longest to be reduced: a black row after each white one.
  const points = new Uint8Array(width * height * 3).fill(255);
  for (let row = 1; row < height; row += 2) {
    points.fill(0, row * width * 3, (row + 1) * width * 3);
  }
  let turns = 0;
  let timer: NodeJS.Timeout | undefined;
  const picture = { width, height, channels: 3, bits: 8, points } as const;
  const pages = {
    ...{ cache, sandboxRoot: folder, child: { program: [''], code: [] } },
    sandbox: {
      run: <T>(): Promise<Outcome<T>> => {
        timer = setInterval(() => (turns += 1), 1);
        return Promise.resolve({ ok: true, answer: picture as T, elapsedMs: 0 });
      },
    },
  };
  const made = await drawnPage(
    { pages, logger },
    {
      ...{ bytes: Readable.from([randomBytes(1)]), kind: 'pdf', width, height, masks: [] },
      ...{ page: { number: 1, turn: 0, tilt: 0 }, keep: null },
    },
  );
  clearInterval(timer);
  assert.ok('image' in made);
  assert.ok(turns >= 10, `${String(turns)} turns`);
});

test('encodedPage: points that are a piece of a larger buffer are copied, and that buffer stays [FR-P4-082]', async () => {
  const size = { width: 1, height: 1, channels: 3, bits: 8 } as const;
  const larger = Uint8Array.from([9, 9, 9, 1, 2, 3, 9]);
  const piece = { ...size, points: larger.subarray(3, 6) };
  const whole = { ...size, points: Uint8Array.from([1, 2, 3]) };
  const [one, other] = [
    await encodedPage({ picture: piece, masks: [] }),
    await encodedPage({ picture: whole, masks: [] }),
  ];
  assert.deepEqual(one, other);
  assert.deepEqual([...larger], [9, 9, 9, 1, 2, 3, 9]);
});

test('encodedPage: a mask that does not lie in the picture is an error, and gives no picture [FR-P4-143]', async () => {
  const picture = { width: 1, height: 1, channels: 3, bits: 8, points: new Uint8Array(3) } as const;
  const outside = { left: 0, top: 0, width: 2, height: 1 };
  await assert.rejects(encodedPage({ picture, masks: [outside] }), /picture\.rectangle/);
});

test(
  'encodedPage: a thread that ends without a picture is an error, and is not waited for [FR-P4-082]',
  { timeout: 10_000 },
  async () => {
    const ending = join(folder, 'ending.mjs');
    writeFileSync(ending, 'process.exit(0);');
    const picture = {
      width: 1,
      height: 1,
      channels: 3,
      bits: 8,
      points: new Uint8Array(3),
    } as const;
    await assert.rejects(
      encodedPage({ picture, masks: [] }, pathToFileURL(ending)),
      /page\.encoder_ended/,
    );
  },
);

test('page.keep: only what the cache holds of the page as it is now is kept, with the hash that was told; else nothing is left in the store [FR-P4-144]', async () => {
  const page = newPage({}, true);
  const picture = Buffer.from('an invented picture');
  const input = { practice: a1, page, version: 1, image_hash: sha256(picture) };
  const image = await imageOf({ type: 'page', id: page });
  const setImage = (to: string, hash: string): string =>
    server.sql(
      name,
      `UPDATE files.page SET masked_image = ${to}, image_hash = ${hash} WHERE id = '${page}'`,
    );
  // The name of its picture in the cache does not hang on the image that is kept.
  setImage(`'${image}'`, `'\\x${'0a'.repeat(32)}'`);
  const { output } = await call('page.image', { practice: a1, page });
  setImage('NULL', 'NULL');
  const held = objectsInStore();
  const refused = async (answer: string, more: Row = {}): Promise<void> => {
    assert.equal((await call('page.keep', { ...input, ...more })).answer, answer);
    assert.equal(objectsInStore(), held);
  };
  await refused('busy');
  await cache.put(String(output?.cache_key), picture);
  const asks = keys.requests.length;
  await refused('busy', { version: 2 });
  // Known before anything of it is sealed.
  assert.equal(keys.requests.length, asks);
  await refused('not_found', { practice: a2 });
  assert.equal(lines.join('').includes('page.cache_differs'), false);
  await refused('busy', { image_hash: '0a'.repeat(32) });
  assert.ok(lines.join('').includes('page.cache_differs'));
  keys.refusal = 'unavailable';
  await refused('busy');
  keys.refusal = null;

  assert.equal((await call('page.keep', input)).answer, 'ok');
  assert.equal(objectsInStore(), held + 1);
  const [row] = asked(
    `SELECT encode(image_hash, 'hex') AS hash, version FROM files.page WHERE id = '${page}'`,
  );
  assert.deepEqual(row, { hash: sha256(picture), version: 2 });
  // Not once more.
  assert.equal((await call('page.keep', { ...input, version: 2 })).answer, 'busy');
  assert.equal(objectsInStore(), held + 1);
});

test('page.image: a page of a document of the firm is named without a practice, for those who see it [FR-P4-142, SR-P4-029]', async () => {
  const page = newPage({ practice: null, kind: 'insurer_reference_document' }, true);
  const image = await imageOf({ type: 'page', id: page }, null, 'keeper');
  const hash = '0a'.repeat(32);
  server.sql(
    name,
    `UPDATE files.page SET masked_image = '${image}', image_hash = '\\x${hash}' WHERE id = '${page}'`,
  );
  const { answer, output } = await call('page.image', { practice: null, page }, 'librarian');
  assert.deepEqual(
    [answer, output?.from, output?.masked, output?.image_hash],
    ['ok', 'kept', true, hash],
  );
  assert.deepEqual(
    asked("SELECT detail FROM audit.event WHERE action = 'page.viewed' ORDER BY id DESC LIMIT 1"),
    [{ detail: { page, masked: true, from: 'kept', restricted_kind: null } }],
  );
  for (const [practice, who] of [
    [a1, 'librarian'],
    [a1, 'keeper'],
    [null, 'manager'],
    [null, 'ordinary'],
  ] as const) {
    assert.equal((await call('page.image', { practice, page }, who)).answer, 'not_found', who);
  }
});

test('page.image: a document without a stored file is not found, with its log code [FR-P4-081]', async () => {
  const input = { practice: a1, page: newPage() };
  assert.equal((await call('page.image', input)).answer, 'not_found');
  const [line = ''] = lines.filter((one) => one.includes('"page.object_missing"'));
  assert.equal((JSON.parse(line) as Row).reason, 'not_found');
});
