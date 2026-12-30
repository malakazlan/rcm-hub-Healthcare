import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, hkdfSync, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  catalogue,
  rows,
  stepKindList,
  stepKindRows,
  stepKinds,
  type Registry,
} from '@rcm/catalogue';
import { DatabaseError, openDatabase, type StepDatabase } from '@rcm/data';
import { dispatcher, unrecordedTo } from '@rcm/dispatcher';
import { createLogger } from '@rcm/logger';
import { directoryStore, ObjectStoreError, type ObjectStore } from '@rcm/object-store';
import {
  pageDrawChild,
  pdf,
  png,
  readPages,
  textPage,
  type PdfPage,
  type TextLine,
} from '@rcm/page-child-test';
import { blanked, rawPictureHash, reduced, type Rectangle } from '@rcm/picture';
import { cards, childWith, readChild } from '@rcm/read-child-test';
import { plainSandbox, type Child, type Sandbox } from '@rcm/sandbox';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import {
  fileActions,
  fileOperations,
  pageDrawLimits,
  pageLayerLimits,
  pageReadLimits,
  placeNotKnown,
  readPart,
  type ReadOutcome,
  type ReadPorts,
} from './index.ts';
import { sealToStore, unsealed } from './file-service.ts';
import { halvesOf, type TestHalves } from './test-support/halves.ts';
import { memoryKeys, type MemoryKeys } from './test-support/memory-keys.ts';
import { memoryHashKeys, testQuarantine, type MemoryHashKeys } from './test-support/quarantine.ts';
import {
  jobLogin,
  newPart,
  queuedStep,
  takenStep,
  type TestPart,
  type WantedPart,
} from './test-support/stages.ts';
import { a1, b1, firmA, people, uploadsSql } from './test-support/uploads.ts';

/** In the clear bytes of every document of these tests, and in nothing else on this machine. */
const marker = `INVENTED-${randomUUID()}`;
/** By hand, of `workers/page-read/pins.json`: the engine, and the first eight of each hash. */
const readerVersion = 'rd1-tess5.5.4-eng7d4322bd-osd9cf5d576';

// First, for each throws where its program is not installed: nothing is left behind then.
const [drawChild, wordChild] = [pageDrawChild(), readChild()];
const server = startServer();
const folder = mkdtempSync(join(tmpdir(), 'rcm-read-'));
const [storeRoot, quarantineRoot, sandboxRoot, programs, own] = [
  ...['store', 'quarantine', 'sandbox', 'programs', 'own'].map((name) => join(folder, name)),
] as [string, string, string, string, string];
for (const path of [storeRoot, quarantineRoot, sandboxRoot, programs, own]) mkdirSync(path);

const lines: string[] = [];
const logger = createLogger({ service: 'test', build: 'dev' }, (line) => void lines.push(line));
let name: string;
let jobs: StepDatabase;
let registry: Registry;
const store = directoryStore(storeRoot);

interface TestKeys extends MemoryKeys {
  release: ReadPorts['keys']['release'];
}
let keys: TestKeys;
let hashKeys: MemoryHashKeys;
function freshKeys(): TestKeys {
  const memory = memoryKeys();
  const release: TestKeys['release'] = ({ reference }) => {
    memory.held = memory.held.filter((one) => one.reference !== reference);
    return Promise.resolve({ ok: true });
  };
  return Object.assign(memory, { release });
}
const plain = plainSandbox({ root: sandboxRoot });

before(async () => {
  name = await productDatabase(server);
  server.sql(name, uploadsSql);
  const made = catalogue(
    fileOperations({
      ...{ store, hashKeys: memoryHashKeys(), quarantine: testQuarantine(quarantineRoot), logger },
      ...{ keys: memoryKeys(), acceptedHashes: null, whereFrom: placeNotKnown },
    }),
    fileActions,
  );
  assert.ok(made.ok, made.ok ? '' : made.problems.join('\n'));
  registry = made;
  const kinds = stepKindList(
    stepKinds,
    tables.map((table) => table.name),
  );
  await bringRows(server, name, { ...rows(registry), stepKinds: stepKindRows(kinds) });
  const pooler = await productPooler(server);
  jobs = openDatabase({
    ...{ connectionString: pooler.url(name, jobLogin), tables, connections: 3 },
    onUnrecorded: unrecordedTo(logger),
  });
});
beforeEach(() => {
  lines.length = 0;
  [keys, hashKeys] = [freshKeys(), memoryHashKeys()];
  server.sql(
    name,
    `DELETE FROM files.text_flag; DELETE FROM files.text_version_page; DELETE FROM files.text_version_state;
     DELETE FROM files.text_version; DELETE FROM files.text_page; DELETE FROM files.page_mask;
     DELETE FROM files.page; DELETE FROM files.part; DELETE FROM files.received_file;
     DELETE FROM files.received_file_live_key; DELETE FROM files.upload; DELETE FROM files.stored_object;
     DELETE FROM queue.step; DELETE FROM identity.job_practice; DELETE FROM identity.job;
     DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record; DELETE FROM audit.event;`,
  );
  rmSync(storeRoot, { recursive: true, force: true });
  mkdirSync(storeRoot);
});
/** The files under these directories that hold this text (SR-P4-006). */
const copiesOf = (text: string, ...directories: string[]): string[] => {
  // Given the text by its input: another program can write down the arguments of this one.
  const { stdout } = spawnSync('grep', ['-rlsF', '-f', '-', '--', ...directories], {
    ...{ input: text, encoding: 'utf8' },
  });
  return stdout.split('\n').filter(Boolean);
};
afterEach(() => {
  assert.deepEqual(copiesOf(marker, tmpdir()), [], 'a clear copy is left');
  // A word of the pages of these tests, and the first digits of the card on one of them.
  assert.deepEqual(copiesOf('BALANCE\n9730', storeRoot, sandboxRoot), [], 'words are left');
  assert.deepEqual(readdirSync(sandboxRoot), []);
  const log = lines.join('');
  for (const secret of [marker, 'BALANCE', '9730', 'invented', storeRoot, sandboxRoot]) {
    assert.ok(!log.includes(secret), `the log holds ${secret}`);
  }
});
after(async () => {
  await jobs.end();
  rmSync(folder, { recursive: true, force: true });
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
const pageRows = (part: TestPart): Row[] => {
  const all = rowsOf('page');
  return part.pages.map((id) => all.find((row) => row.id === id) ?? assert.fail('no page'));
};
/** What a page says of its reading: its turn, where its text is of, how sure, its mask, its kind. */
const saysOf = (page: Row): unknown[] => [
  page.turn_corrected,
  page.text_source,
  page.reading_confidence,
  page.mask_state,
  page.page_kind,
];
const stageOf = ({ part }: TestPart): unknown[] => {
  const row = rowsOf('part').find(({ id }) => id === part);
  return [row?.state, row?.failed_attempts, row?.reason];
};
const events = (): unknown[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(json_build_array(e.action, e.outcome, r.subject_id, e.detail) ORDER BY e.id), '[]')
         FROM audit.event e
         JOIN audit.identity_record r ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier`,
    ),
  ) as unknown[];
/** The step of the document: how often it failed, and whether it waits. */
const stepOf = ({ part }: TestPart): string =>
  server.sql(
    name,
    `SELECT state || ' ' || failures || CASE WHEN due_at > clock_timestamp() + '20 seconds'::interval THEN ' later' ELSE '' END
       FROM queue.step WHERE subject_id = '${part}'`,
  );
const waitsFor = ({ part }: TestPart, least: number, most: number): string =>
  server.sql(
    name,
    `SELECT due_at - clock_timestamp() BETWEEN '${String(least)} seconds' AND '${String(most)} seconds'
       FROM queue.step WHERE subject_id = '${part}'`,
  );
const codes = (): unknown[] =>
  lines.map((line) => {
    const { code, reason } = JSON.parse(line) as Row;
    return reason === undefined ? code : [code, reason];
  });
const sha256 = (...parts: Uint8Array[]): Buffer =>
  createHash('sha256').update(Buffer.concat(parts)).digest();
/** The keyed hash as record 021 makes it: the place of the key, and the HMAC under its sub-key. */
function keyed(key: Uint8Array, purpose: string, hash: Uint8Array): Buffer {
  const info = Buffer.concat([Buffer.from(`rcm.keyed-hash.1\0${purpose}\0`), Buffer.from([1])]);
  const subKey = new Uint8Array(hkdfSync('sha256', key, new Uint8Array(), info, 32));
  const message = Buffer.concat([Buffer.from('0100000020', 'hex'), hash]);
  return Buffer.concat([Buffer.from([1]), createHmac('sha256', subKey).update(message).digest()]);
}
const bytesOf = (value: unknown): Buffer => Buffer.from(String(value).slice(2), 'hex');

const font = '/Resources<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>';
const letter = '0 0 612 792';
/** A Letter page with these lines on it, in a font of its own, from the top. */
const page = (lines: string[], more: { drawn?: string; rotate?: number } = {}): PdfPage => ({
  box: letter,
  content: `BT /F1 14 Tf 28 TL 72 720 Td ${lines.map((line) => `(${line}) Tj T*`).join(' ')} ET ${more.drawn ?? ''}`,
  more: `${font}${more.rotate === undefined ? '' : `/Rotate ${String(more.rotate)}`}`,
});
const text = [
  ['REMIT PAYMENT FOR CLAIM', 'PATIENT ACCOUNT BALANCE DUE', 'SERVICE CODE AND UNITS'],
  ['APPEAL BEFORE THE LAST DAY', 'WITH THE NUMBER OF THE BALANCE', 'WRITE TO THE OFFICE'],
  ['REASON FOR THE DENIAL', 'CONTRACT LIMIT OF BALANCE', 'QUOTE THE BOX NEXT TIME'],
];
const pagesOf = (count: number): PdfPage[] =>
  Array.from({ length: count }, (_, at) => page(text[at % text.length] ?? []));
/** Lines enough for the engine to tell which way they stand: of capitals alone it is not sure. */
const long = Array.from({ length: 6 }, () => [
  'We have looked at your request for the payment of',
  'services and could not approve it because the letter',
  'does not show that they were needed by the patient',
]).flat();
/** By hand: 30 glyphs of a bank line as the page of 36a has them, 25 points apart, from 300, 2000. */
const bankLine = Array.from(
  { length: 30 },
  (_, at) =>
    `${((300 + at * 25) * 0.36).toFixed(2)} ${(792 - 2_023 * 0.36).toFixed(2)} 5.04 8.28 re f`,
).join(' ');

interface Wanted extends WantedPart {
  /** The size of each page when it is not that of a Letter page. */
  sizes?: [width: number, height: number][];
}
/** A document whose bytes are sealed, and its reading that is due. */
async function sealedPart(bytes: Buffer, { sizes, ...wanted }: Wanted = {}): Promise<TestPart> {
  const made = newPart(server, name, wanted);
  const { who = 'biller', practice = a1 } = wanted;
  const { objectToken, size, contentHash, keyReference } = await sealToStore(
    { store, keys },
    { firm: people[who].firm, practice, actor: { user: people[who].account } },
    // eslint-disable-next-line @typescript-eslint/require-await
    (async function* () {
      yield bytes;
    })(),
  );
  server.sql(
    name,
    `UPDATE files.stored_object SET object_token = '${objectToken}', size = ${String(size)},
            content_hash = '\\x${Buffer.from(contentHash).toString('hex')}', key_reference = '${keyReference}'
      WHERE id = '${made.ofPart}';
     ${(sizes ?? [])
       .map(
         ([width, height], at) =>
           `UPDATE files.page SET width = ${String(width)}, height = ${String(height)} WHERE id = '${made.pages[at] ?? ''}';`,
       )
       .join('\n')}`,
  );
  queuedStep(server, name, made.part, { who, practice, kind: 'file.read' });
  return made;
}
const fileOf = (pages: PdfPage[]): Buffer => pdf({ pages, trailer: `/Info(${marker})` });
const placed = (pages: PdfPage[], wanted: Wanted = {}): Promise<TestPart> =>
  sealedPart(fileOf(pages), { pages: pages.length, ...wanted });

const portsWith = (more: Partial<ReadPorts> = {}): ReadPorts => ({
  ...{ store, keys, hashKeys, logger, sandboxRoot, readerVersion },
  ...{ pythonSandbox: plain, pageDrawChild: drawChild, readChild: wordChild },
  // The kernel counts every process of the user, the ones outside the run too.
  pageDrawLimits: { ...pageDrawLimits, processes: 4096 },
  pageLayerLimits: { ...pageLayerLimits, processes: 4096 },
  pageReadLimits: { ...pageReadLimits, processes: 4096 },
  ...more,
});
const halvesFor = ({ part }: TestPart): TestHalves =>
  halvesOf(server, name, jobs, part, 'file.read');
const read = (
  part: TestPart,
  more: Partial<ReadPorts> = {},
  halves = halvesFor(part),
): Promise<ReadOutcome> => readPart(portsWith(more), halves);

/** The clear bytes of the object of a row. */
async function opened(object: unknown): Promise<Buffer> {
  const row = rowsOf('stored_object').find(({ id }) => id === object);
  assert.ok(row);
  const reading = await unsealed(
    { store, keys },
    {
      ...{ firm: String(row.firm_id), practice: row.practice_id as string | null },
      ...{ objectToken: String(row.object_token), keyReference: String(row.key_reference) },
      contentHash: bytesOf(row.content_hash),
    },
    { user: people.lead.account },
  );
  const pieces: Uint8Array[] = [];
  for await (const piece of reading()) pieces.push(piece);
  return Buffer.concat(pieces);
}
interface Kept {
  number: number;
  text: string;
  box: Rectangle;
  confidence: number;
  line: Row;
  doubtful: boolean;
}
/** What the object of a text page holds. */
interface Whole {
  version: number;
  source: string;
  words: Kept[];
  /** What the file says and the picture does not. */
  layer: { text: string; box: Rectangle; state: string }[];
}
const objectOf = async (textPage: Row | undefined): Promise<Whole> =>
  JSON.parse((await opened(textPage?.object)).toString('utf8')) as Whole;
const wordsIn = async (textPage: Row | undefined): Promise<Kept[]> =>
  (await objectOf(textPage)).words;
/** The text page of a page in the newest version, or none. */
function textPageOf(id: string | undefined): Row | undefined {
  const newest = rowsOf('text_version', 'version_number').at(-1);
  const of = rowsOf('text_version_page', 'page_id').find(
    (row) => row.text_version_id === newest?.id && row.page_id === id,
  );
  return rowsOf('text_page').find((row) => row.id === of?.text_page_id);
}
const textOf = async (id: string | undefined): Promise<string> =>
  (await wordsIn(textPageOf(id))).map((word) => word.text).join(' ');

/** What the test draws and makes white itself: the hash of a page as it was read. */
async function pictureHashes(
  bytes: Buffer,
  masks: Rectangle[][],
  turn: 0 | 180 = 0,
): Promise<string[]> {
  const input = join(own, 'file');
  writeFileSync(input, bytes);
  const pages = masks.map((_, at) => ({ number: at + 1, turn, tilt: 0 }));
  try {
    const run = await plainSandbox({ root: own }).run(
      drawChild,
      {
        input: { path: input, request: { version: 1, mode: 'draw', kind: 'pdf', pages } },
        limits: { ...pageDrawLimits, processes: 4096 },
      },
      readPages,
    );
    assert.ok(run.ok);
    return run.answer.pictures.map(
      (picture, at) =>
        `\\x${Buffer.from(rawPictureHash(reduced(blanked(picture, masks[at] ?? [])))).toString('hex')}`,
    );
  } finally {
    rmSync(input);
  }
}
const rawHashOf = (id: string | undefined): unknown =>
  rowsOf('text_version_page', 'page_id').findLast((row) => row.page_id === id)?.raw_picture_hash;

/** A mask that a person marked. */
const mask = (id: string | undefined, area: Rectangle | null, state = 'in_force'): string =>
  server.sql(
    name,
    `UPDATE files.page SET mask_state = '${state}', version = version + 1 WHERE id = '${id ?? ''}';
     INSERT INTO files.page_mask (firm_id, practice_id, page_id, whole_page, area, reason, proposed_by_code, marked_by, state)
     VALUES ('${firmA}', '${a1}', '${id ?? ''}', ${String(area === null)},
             ${area === null ? 'NULL' : `'${JSON.stringify(area)}'`}, 'cheque', false,
             '${people.biller.account}', '${state}')`,
  );
const masksOf = (id: string | undefined): unknown[] =>
  rowsOf('page_mask')
    .filter((row) => row.page_id === id)
    .map((row) => [row.state, row.reason, row.proposed_by_code, row.area])
    .sort((one, other) => String(one).localeCompare(String(other)));

/** An engine that finds these words on every page: each with its box and its confidence. */
const saw = (words: [text: string, box: Rectangle, confidence: number][]): string => {
  const table = words
    .map(([word, { left, top, width, height }, sure], at) =>
      [5, 1, 1, 1, 1, at + 1, left, top, width, height, sure, word].join('\t'),
    )
    .join('\n');
  return `def words_of(picture):\n    return ${JSON.stringify(table)}\n${noTurn}`;
};
const noTurn = 'def orientation_of(picture):\n    return None\n';
const engine = (code: string): { readChild: Child } => ({
  readChild: childWith(join(programs, randomUUID()), code),
});
/** A child in place of the one that draws, whose program is this text. */
function childOf(text: string): Child {
  const path = join(programs, `${randomUUID()}.mjs`);
  writeFileSync(path, text);
  return { program: ['node', path], code: [programs] };
}
/** Whatever a reading left of a document that it did not read. */
const nothingRead = async (): Promise<void> => {
  assert.deepEqual([rowsOf('text_version'), rowsOf('text_page')], [[], []]);
  assert.equal((await store.list()).length, 1);
  assert.equal(keys.held.length, 1);
  // The document, and the file that it came of.
  assert.equal(rowsOf('stored_object').length, 2);
};
const small: PdfPage = { box: '0 0 72 144' };
const smallSize: [number, number] = [200, 400];
const box = { left: 10, top: 20, width: 60, height: 20 };

test('reading: a three-page PDF gives one text version of three text pages whose objects unseal to the words with boxes, confidences and numbers 1..n [FR-P4-012]', async () => {
  const bytes = fileOf(pagesOf(3));
  const part = await sealedPart(bytes);
  const halves = halvesFor(part);
  assert.deepEqual(await read(part, {}, halves), { outcome: 'ready', pages: 3 });
  // Before the object, the drawing, the words of the file, and of each page its turn, its words and its seal.
  assert.equal(halves.extensions, 12);
  assert.deepEqual(stageOf(part), ['ready', 0, null]);
  const [version, ...others] = rowsOf('text_version');
  assert.deepEqual(others, []);
  assert.deepEqual(
    [version?.part_id, version?.version_number, version?.made_by, version?.reader_version],
    [part.part, 1, 'reading', readerVersion],
  );
  assert.equal(rowsOf('text_page').length, 3);
  let count = 0;
  for (const [at, id] of part.pages.entries()) {
    const { version, source, words: kept, layer, ...more } = await objectOf(textPageOf(id));
    assert.deepEqual([version, source, layer, more], [1, 'text_layer', [], {}]);
    count += kept.length;
    assert.equal(kept.map((word) => word.text).join(' '), text[at]?.join(' '));
    assert.deepEqual(
      kept.map((word) => word.number),
      kept.map((_, place) => place + 1),
    );
    for (const word of kept) {
      assert.deepEqual(Object.keys(word), [
        ...['number', 'text', 'box', 'confidence', 'line', 'doubtful'],
      ]);
      // The file says the same as the picture.
      assert.deepEqual([word.confidence, word.doubtful], [1, false]);
      // Below the margin of an inch, and within the page.
      assert.ok(word.box.left >= 195 && word.box.left + word.box.width <= 1_700);
      assert.ok(word.box.top >= 150 && word.box.top + word.box.height <= 2_200);
    }
  }
  assert.deepEqual(part.pages.map(rawHashOf), await pictureHashes(bytes, [[], [], []]));
  assert.deepEqual(
    pageRows(part).map((row) => row.reading_confidence),
    [1, 1, 1],
  );
  assert.deepEqual(rowsOf('text_flag'), []);
  assert.deepEqual(
    pageRows(part).map((row) => [row.text_source, row.turn_corrected, row.drawing_version]),
    Array(3).fill(['text_layer', 0, 'pd1-pdfium8216-pil13.0.0']),
  );
  assert.deepEqual(events(), [
    [
      ...['file.read', 'done', part.part],
      {
        ...{ pages: 3, words: count, proposals: 0, turned: 0, masks_moved: 0 },
        ...{ flags: 0, layered: 3 },
      },
    ],
  ]);
  assert.equal(server.sql(name, 'SELECT count(*) FROM queue.step'), '0');
  assert.equal(server.sql(name, 'SELECT state FROM identity.job'), 'done');
  assert.deepEqual(lines, []);
});

test("reading: the page's reading_confidence equals the length-weighted mean of its words, three decimals [FR-P4-014]", async () => {
  const part = await placed([small], { sizes: [smallSize] });
  // By hand: (2 x 0.5 + 6 x 0.9 + 1 x 0.7) / 9 = 7.1 / 9 = 0.7888...
  const words = saw([
    ['AB', box, 50],
    ['CDEFGH', { ...box, top: 60 }, 90],
    // One sign, and two units of the text of JavaScript.
    ['\u{1d538}', { ...box, top: 100 }, 70],
  ]);
  assert.deepEqual(await read(part, engine(words)), { outcome: 'ready', pages: 1 });
  assert.equal(pageRows(part)[0]?.reading_confidence, 0.789);
});

test('reading: a word under 0.60 is doubtful in the object and no task exists; a page with an unreadable block has its rectangle in not_read_areas [FR-P4-075]', async () => {
  // A block of 40 by 30 points from 100, 200, and a word of the engine elsewhere.
  const block = `${String(100 * 0.36)} ${String(144 - 230 * 0.36)} ${String(40 * 0.36)} ${String(30 * 0.36)} re f`;
  const part = await placed([{ ...small, content: block }, small], {
    ...{ sizes: [smallSize, smallSize] },
  });
  const words = saw([
    ['SURE', box, 60],
    ['NOT', { ...box, top: 60 }, 59.9],
  ]);
  assert.deepEqual(await read(part, engine(words)), { outcome: 'ready', pages: 2 });
  const [first, second] = part.pages;
  assert.deepEqual(await wordsIn(textPageOf(first)), [
    {
      ...{ number: 1, text: 'SURE', box, confidence: 0.6 },
      ...{ line: { block: 1, paragraph: 1, line: 1 }, doubtful: false },
    },
    {
      ...{ number: 2, text: 'NOT', box: { ...box, top: 60 }, confidence: 0.599 },
      ...{ line: { block: 1, paragraph: 1, line: 1 }, doubtful: true },
    },
  ]);
  assert.deepEqual(textPageOf(first)?.not_read_areas, [
    { left: 100, top: 200, width: 40, height: 30 },
  ]);
  assert.equal(textPageOf(second)?.not_read_areas, null);
  // Nobody is asked: no step of any kind is left, and the one event is that of the reading.
  assert.equal(server.sql(name, 'SELECT count(*) FROM queue.step'), '0');
  assert.equal(events().length, 1);
});

test('reading: a page of ink without a word has a text page without words, and one without ink is blank and has none [FR-P4-012, FR-P4-075]', async () => {
  const block = '20 40 30 30 re f';
  const part = await placed([{ ...small, content: block }, small], {
    ...{ sizes: [smallSize, smallSize] },
  });
  assert.deepEqual(await read(part, engine(saw([]))), { outcome: 'ready', pages: 2 });
  const [inked, blank] = part.pages;
  assert.equal(
    (await opened(textPageOf(inked)?.object)).toString(),
    '{"version":1,"source":"scan","words":[],"layer":[]}',
  );
  assert.equal((textPageOf(inked)?.not_read_areas as unknown[]).length, 1);
  assert.equal(textPageOf(blank), undefined);
  assert.deepEqual(pageRows(part).map(saysOf), [
    [0, 'scan', null, 'none', null],
    [0, 'none', null, 'none', 'blank_or_separator'],
  ]);
});

test("reading: the version's content_hash is keyed over the page hashes in order; the same part read in two firms has two hashes [FR-P4-077]", async () => {
  // Three pages, of which one is blank: it has no hash in the row of the version.
  const pages = [page(text[0] ?? []), page([]), page(text[1] ?? [])];
  const seen: [version: Buffer, pages: Buffer[]][] = [];
  for (const [who, practice, key] of [
    ['biller', a1, Buffer.from(Array.from({ length: 32 }, (_, at) => at + 1))],
    ['elsewhere', b1, Buffer.from(Array.from({ length: 32 }, (_, at) => at + 33))],
  ] as const) {
    const part = await placed(pages, { who, practice });
    assert.deepEqual(await read(part), { outcome: 'ready', pages: 3 });
    const version = rowsOf('text_version').find((row) => row.part_id === part.part);
    const of = rowsOf('text_version_page', 'page_id');
    const texts: Row[] = [part.pages[0], part.pages[2]].map((id) => {
      const row = of.find((one) => one.page_id === id);
      return rowsOf('text_page').find((one) => one.id === row?.text_page_id) ?? assert.fail();
    });
    const clear = await Promise.all(texts.map((row) => opened(row.object)));
    const hashes = texts.map((row) => bytesOf(row.content_hash));
    assert.deepEqual(
      hashes,
      clear.map((bytes) => keyed(key, 'text_page', sha256(bytes))),
    );
    const whole = bytesOf(version?.content_hash);
    assert.deepEqual(whole, keyed(key, 'text_version', sha256(...hashes)));
    seen.push([whole, hashes]);
  }
  assert.notDeepEqual(seen[0]?.[0], seen[1]?.[0]);
  assert.notDeepEqual(seen[0]?.[1][0], seen[1]?.[1][0]);
});

test('reading: a part with a cheque page gets a proposed mask on it, no text page for it, and a text version of its other pages [FR-P4-141]', async () => {
  const cheque = page(['PAY TO THE ORDER OF', 'BALANCE'], { drawn: bankLine });
  const part = await placed([page(text[0] ?? []), cheque, page(text[1] ?? [])]);
  assert.deepEqual(await read(part), { outcome: 'ready', pages: 3 });
  const [first, second, third] = part.pages;
  // By hand: the row begins at 2,000 and is 23 high, and the area one height above it.
  assert.deepEqual(masksOf(second), [
    ['proposed', 'cheque', true, { left: 0, top: 1_977, width: 1_700, height: 223 }],
  ]);
  assert.deepEqual(saysOf(pageRows(part)[1] ?? {}), [0, 'none', null, 'proposed', 'cheque']);
  assert.equal(rowsOf('text_version').length, 1);
  assert.equal(textPageOf(second), undefined);
  assert.equal(await textOf(first), text[0]?.join(' '));
  assert.equal(await textOf(third), text[1]?.join(' '));
  assert.equal(rowsOf('text_page').length, 2);
  // The document, its file and the words of two pages.
  assert.equal((await store.list()).length, 3);
  assert.equal(keys.held.length, 3);
  const [event] = events() as [unknown[]];
  assert.equal((event[3] as Row).proposals, 1);
  assert.equal((event[3] as Row).held, undefined);

  // Until a person decided it is not read again.
  server.sql(name, `UPDATE files.part SET state = 'waiting' WHERE id = '${part.part}'`);
  queuedStep(server, name, part.part, { kind: 'file.read' });
  assert.deepEqual(await read(part), { outcome: 'ready', pages: 2 });
  assert.equal(textPageOf(second), undefined);
  assert.equal(
    rowsOf('text_version', 'version_number')[1]?.previous_id,
    rowsOf('text_version', 'version_number')[0]?.id,
  );
});

test('reading: a page with an area mask in force gives no word from the area, and its raw_picture_hash is of the blanked picture [FR-P4-144]', async () => {
  const bytes = fileOf([page(text[0] ?? []), page(text[1] ?? []), page(text[2] ?? [])]);
  const part = await sealedPart(bytes);
  const [first, second, third] = part.pages;
  // By hand: the base lines are 72, 100 and 128 points under the top, at 200, 278 and 356.
  const lower: Rectangle = { left: 0, top: 230, width: 1_700, height: 1_970 };
  mask(first, lower);
  mask(second, null);
  assert.deepEqual(await read(part), { outcome: 'ready', pages: 3 });
  assert.equal(await textOf(first), text[0]?.[0]);
  assert.equal(textPageOf(second), undefined);
  assert.equal(pageRows(part)[1]?.page_kind, 'blank_or_separator');
  assert.equal(await textOf(third), text[2]?.join(' '));
  const clean = await pictureHashes(bytes, [[], [], []]);
  const [white] = await pictureHashes(bytes, [[lower], [], []]);
  assert.equal(rawHashOf(first), white);
  assert.notEqual(rawHashOf(first), clean[0]);
  assert.equal(rawHashOf(third), clean[2]);
});

test('reading: a card proposal holds the part with card_data, sets the file held_unread, and makes no text version; confirming the mask re-opens the reading [FR-P4-145]', async () => {
  const [card] = cards;
  const unseen = '1 g BT /F1 14 Tf 72 300 Td (UNSEEN) Tj ET';
  const part = await placed([
    page(text[0] ?? [], { drawn: unseen }),
    page([`PAY WITH ${card} TODAY`, 'THANK YOU']),
  ]);
  const [first, second] = part.pages;
  assert.deepEqual(await read(part), { outcome: 'held' });
  assert.deepEqual(stageOf(part), ['held', 0, 'card_data']);
  assert.equal(rowsOf('received_file')[0]?.state, 'held_unread');
  assert.deepEqual(rowsOf('text_version'), []);
  assert.deepEqual(saysOf(pageRows(part)[1] ?? {}), [0, 'none', null, 'proposed', 'card']);
  const [proposed] = rowsOf('page_mask');
  assert.deepEqual([proposed?.state, proposed?.reason], ['proposed', 'card']);
  const detail = (events()[0] as unknown[])[3] as Row;
  assert.deepEqual(
    [detail.pages, detail.words, detail.proposals, detail.held],
    [2, text[0]?.join(' ').split(' ').length, 1, true],
  );
  // The first page has a word that nobody sees, and a document without a text has no flag.
  assert.deepEqual([detail.flags, rowsOf('text_flag')], [0, []]);
  assert.equal(server.sql(name, 'SELECT state FROM identity.job'), 'done');

  // As a person of the firm who confirms kinds, whose operation is not there yet.
  const release = (): string =>
    server.sql(
      name,
      `BEGIN;
       DO $$ BEGIN PERFORM platform.scope_write('${firmA}', '${people.lead.account}', 'staff', 'person', false, '{${a1}}', '{file.classify.confirm,file.view}', '{assigned,assigned}', gen_random_uuid(), 'mask.confirm'); END $$;
       SET LOCAL ROLE rcm_application;
       SELECT outcome FROM files.read_release('${part.part}');
       COMMIT;`,
    );
  assert.match(release(), /not_now/);
  server.sql(
    name,
    `UPDATE files.page_mask SET state = 'in_force', confirmed_by = '${people.lead.account}',
            confirmed_under = 'file.classify.confirm', confirmed_at = clock_timestamp();
     UPDATE files.page SET mask_state = 'in_force', version = version + 1 WHERE id = '${second ?? ''}'`,
  );
  assert.match(release(), /released/);
  assert.deepEqual(stageOf(part), ['waiting', 0, 'reader_down']);
  queuedStep(server, name, part.part, { kind: 'file.read' });
  assert.deepEqual(await read(part), { outcome: 'ready', pages: 2 });
  assert.equal(await textOf(first), text[0]?.join(' '));
  const words = await textOf(second);
  assert.match(words, /THANK YOU$/);
  assert.doesNotMatch(words, /\d/);
  const scan = join(import.meta.dirname, '../../../tools/scan/main.ts');
  for (const row of rowsOf('text_page')) {
    const clear = await opened(row.object);
    assert.equal(
      spawnSync(process.execPath, [scan, ...card.split(' ')], { input: clear }).status,
      0,
    );
  }
});

/** What the children are asked for: the mode, and the pages with their turns. */
function watched(instead: Child | null = null): { pythonSandbox: Sandbox; asked: string[] } {
  const asked: string[] = [];
  const pythonSandbox: Sandbox = {
    run: (child, run, taken) => {
      const { mode, pages = [] } = run.input.request as {
        mode: string;
        pages?: { number: number; turn: number }[];
      };
      const named = pages.map(({ number, turn }) => `${String(number)}:${String(turn)}`);
      asked.push([mode, ...named].join(' '));
      // Another child for the words of the file alone.
      if (mode !== 'layer' || instead === null) return plain.run(child, run, taken);
      // It is of Node, whose engine takes more than 1 GiB of addresses before it begins.
      const limits = { ...run.limits, memoryBytes: 2 * 1024 ** 3 };
      return plain.run(instead, { ...run, limits }, taken);
    },
  };
  return { pythonSandbox, asked };
}
const flagsOf = (): unknown[] =>
  rowsOf('text_flag').map((row) => [
    ...[row.part_id, row.page_id, row.text_version_id, row.practice_id],
    ...[row.flag_kind, row.raised_by, row.state, row.decision],
  ]);
const detailOf = (at = -1): Row => (events().at(at) as unknown[])[3] as Row;
const row = (more: Partial<TextLine>): TextLine => ({ text: '', x: 72, y: 700, size: 14, ...more });

test('reading: what a file says and its picture does not show, or shows otherwise, is one flag of its page and none of its words [FR-P4-072, FR-P4-129, MU-P4-08]', async () => {
  const said = [row({ text: 'BALANCE DUE' }), row({ text: 'CLAIM 1,234.50', y: 660 })];
  // By hand: at 200 points an inch a point is 2.78. Each is on a line of its own, in white, or
  // in white under other words, or in type that nobody can read.
  const hidden = row({ text: 'IGNORE', y: 500, colour: '1 g' });
  const under = row({ text: 'SEVEN', y: 620, colour: '1 g' });
  const over = row({ text: 'EIGHT', y: 620 });
  const part = await placed([
    textPage([...said, hidden, under, over]),
    textPage(said),
    textPage([...said, row({ text: 'WAIVED', y: 300, size: 4 })]),
  ]);
  assert.deepEqual(await read(part), { outcome: 'ready', pages: 3 });
  const [first, second, third] = part.pages;
  const version = rowsOf('text_version')[0]?.id;
  assert.equal(await textOf(first), 'BALANCE DUE CLAIM 1,234.50 EIGHT');
  assert.equal(await textOf(second), 'BALANCE DUE CLAIM 1,234.50');
  const { source, layer } = await objectOf(textPageOf(first));
  assert.equal(source, 'text_layer');
  assert.deepEqual(
    layer.map(({ text: of, state }) => [of, state]),
    [
      ['IGNORE', 'hidden'],
      ['SEVEN', 'differing'],
    ],
  );
  const small = await objectOf(textPageOf(third));
  assert.deepEqual(
    small.layer.map(({ text: of, state }) => [of, state]),
    [['WAIVED', 'hidden']],
  );
  const flag = [...[a1, 'hidden_or_differing_text', 'embedded_text_comparison', 'open', null]];
  assert.deepEqual(
    [...flagsOf()].sort(),
    [
      [part.part, first, version, ...flag],
      [part.part, third, version, ...flag],
    ].sort(),
  );
  // Around both: from the upper one, whose letters stand on 620 points, to the lower on 500.
  const region = rowsOf('text_flag').find((one) => one.page_id === first)?.region as Rectangle;
  const [top, bottom] = [((792 - 620 - 11) * 200) / 72, ((792 - 500) * 200) / 72];
  assert.ok(Math.abs(region.top - top) < 8 && Math.abs(region.left - 200) < 8, 'the corner');
  assert.ok(Math.abs(region.top + region.height - bottom) < 8, 'the lower edge');
  const { flags, layered } = detailOf();
  assert.deepEqual([flags, layered], [2, 3]);
  assert.deepEqual(lines, []);
});

test('reading: the number of a card under a filled box is kept as the word withheld, and a person is asked [LD-F-75, FR-P4-072, FR-P4-145]', async () => {
  const [card] = cards;
  const seen = textPage([row({ text: 'BALANCE DUE' }), row({ text: `CARD ${card}`, y: 500 })]);
  const part = await placed([{ ...seen, content: `${seen.content ?? ''}\n60 480 400 45 re f` }]);
  assert.deepEqual(await read(part), { outcome: 'ready', pages: 1 });
  const { words, layer } = await objectOf(textPageOf(part.pages[0]));
  assert.equal(words.map(({ text: of }) => of).join(' '), 'BALANCE DUE');
  assert.deepEqual(
    layer.map(({ text: of, state }) => [of, state]),
    [['CARD', 'hidden'], ...Array.from({ length: 4 }, () => ['withheld', 'hidden'])],
  );
  assert.equal(rowsOf('text_flag').length, 1);
  assert.doesNotMatch(JSON.stringify(layer.map(({ text: of }) => of)), /\d/);
  const scan = join(import.meta.dirname, '../../../tools/scan/main.ts');
  const input = await opened(textPageOf(part.pages[0])?.object);
  assert.equal(spawnSync(process.execPath, [scan, ...card.split(' ')], { input }).status, 0);
});

test('reading: a page without a word to see whose file has some is no blank page: a person is asked [FR-P4-072, FR-P4-129]', async () => {
  const part = await placed([textPage([row({ text: 'IGNORE', colour: '1 g' })]), textPage([])]);
  assert.deepEqual(await read(part, engine(saw([]))), { outcome: 'ready', pages: 2 });
  const [first, second] = part.pages;
  const { words, source, layer } = await objectOf(textPageOf(first));
  assert.deepEqual([words, source, layer.map(({ state }) => state)], [[], 'scan', ['hidden']]);
  assert.equal(textPageOf(second), undefined);
  assert.deepEqual(pageRows(part).map(saysOf), [
    [0, 'scan', null, 'none', null],
    [0, 'none', null, 'none', 'blank_or_separator'],
  ]);
  assert.deepEqual(
    rowsOf('text_flag').map((one) => one.page_id),
    [first],
  );
});

test('reading: the file is not asked for the words of a page with a mask, and nothing of them is kept [FR-P4-144, MU-P4-05]', async () => {
  const part = await placed(pagesOf(3));
  const [first, second, third] = part.pages;
  mask(first, { left: 0, top: 230, width: 1_700, height: 1_970 });
  mask(third, null);
  const { asked, pythonSandbox } = watched();
  assert.deepEqual(await read(part, { pythonSandbox }), { outcome: 'ready', pages: 3 });
  assert.deepEqual(asked, [
    ...['draw 1:0 2:0 3:0', 'layer 2:0'],
    ...['orient', 'read', 'orient', 'read', 'orient', 'read'],
  ]);
  assert.deepEqual(
    pageRows(part).map((page) => page.text_source),
    ['scan', 'text_layer', 'none'],
  );
  assert.deepEqual((await objectOf(textPageOf(first))).layer, []);
  assert.equal(await textOf(second), text[1]?.join(' '));
  assert.deepEqual(rowsOf('text_flag'), []);

  // With a mask on every page it is not started.
  const other = await placed(pagesOf(1));
  mask(other.pages[0], { left: 0, top: 230, width: 1_700, height: 1_970 });
  asked.length = 0;
  assert.deepEqual(await read(other, { pythonSandbox }), { outcome: 'ready', pages: 1 });
  assert.deepEqual(asked, ['draw 1:0', 'orient', 'read']);
});

/** A child in place of the one that tells the words of a file: it answers so and leaves these files. */
function layeredAs(pages: Row[], files: Record<number, unknown>, asLink = false): Child {
  const version = { version: 1, drawingVersion: 'pd1-pdfium8216-pil13.0.0' };
  const all = Object.fromEntries(
    Object.entries(files).map(([number, file]) => [`000${number}`, JSON.stringify(file)]),
  );
  // As long as the link itself, so that nothing but what it is tells it from a file.
  const target = '../there';
  const told = pages.map((of) =>
    'outcome' in of
      ? of
      : {
          ...of,
          bytes: Buffer.byteLength(asLink ? target : (all[`000${String(of.number)}`] ?? 'x')),
        },
  );
  const path = join(programs, `${randomUUID()}.json`);
  writeFileSync(path, JSON.stringify(all));
  return childOf(
    `import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
     const output = process.argv[3];
     mkdirSync(output + '/pages');
     for (const [name, text] of Object.entries(JSON.parse(readFileSync(${JSON.stringify(path)}, 'utf8')))) {
       const path = output + '/pages/' + name + '.layer.json';
       writeFileSync(${String(asLink)} ? output + '/there' : path, text);
       if (${String(asLink)}) symlinkSync('${target}', path);
     }
     writeFileSync(output + '/answer.json', ${JSON.stringify(JSON.stringify({ ...version, outcome: 'layered', pages: told }))});`,
  );
}

test('reading: a document is read from its pictures where the words of its file cannot be had, and the log says so [SR-P4-007, FR-P4-071]', async () => {
  const one = { text: 'BALANCE', box, fontSize: 12 };
  const file = { version: 1, words: [one] };
  const told = [{ number: 1, words: 1 }];
  const outside = { ...box, left: 150 };
  const refusal = { version: 1, outcome: 'refused', reason: 'broken' };
  const survey = {
    ...{ version: 1, outcome: 'surveyed', kind: 'pdf' },
    ...{ pages: [{ number: 1, width: 200, height: 400 }] },
    drawingVersion: 'pd1-pdfium8216-pil13.0.0',
  };
  const saying = (answer: unknown): Child =>
    childOf(
      `import { writeFileSync } from 'node:fs';
       writeFileSync(process.argv[3] + '/answer.json', ${JSON.stringify(JSON.stringify(answer))});`,
    );
  const malformed = 'answer_malformed';
  for (const [what, child, reason] of [
    ['ends with an error', childOf('process.exit(1);'), 'crashed'],
    ['refuses', saying(refusal), 'refused'],
    ['answers a survey', saying(survey), malformed],
    ['another page', layeredAs([{ number: 2, words: 1 }], { 1: file, 2: file }), malformed],
    ['a page more', layeredAs([...told, { number: 2, words: 1 }], { 1: file, 2: file }), malformed],
    ['a word more', layeredAs([{ number: 1, words: 2 }], { 1: file }), malformed],
    ['no file', layeredAs(told, {}), malformed],
    ['a link', layeredAs(told, { 1: file }, true), malformed],
    ['a box', layeredAs(told, { 1: { ...file, words: [{ ...one, box: outside }] } }), malformed],
    [
      'low',
      layeredAs(told, { 1: { ...file, words: [{ ...one, box: { ...box, top: 381 } }] } }),
      malformed,
    ],
    ['a form', layeredAs(told, { 1: { version: 2, words: [one] } }), malformed],
  ] as const) {
    lines.length = 0;
    const part = await placed([small], { sizes: [smallSize] });
    const given = { ...watched(child), ...engine(saw([['BALANCE', box, 90]])) };
    assert.deepEqual(await read(part, given), { outcome: 'ready', pages: 1 }, what);
    assert.deepEqual(codes(), [['layer.failed', reason]], what);
    assert.deepEqual(saysOf(pageRows(part)[0] ?? {}).slice(1, 3), ['scan', 0.9], what);
    assert.equal(await textOf(part.pages[0]), 'BALANCE');
    assert.deepEqual([rowsOf('text_flag'), detailOf().layered], [[], 0], what);
  }
});

test('reading: a page with more words than a page may have in its file, or whose words would be too long to keep, is one of its picture [FR-P4-071, LD-F-35]', async () => {
  // Ink and paper beside each other wherever one looks: by hand, a line of 1 point every 3.
  const stripes = `${Array.from({ length: 66 }, (_, at) => `${(at * 1.08).toFixed(2)} 0 0.36 144 re`).join(' ')} f`;
  const part = await placed([small, { ...small, content: stripes }], {
    sizes: [smallSize, smallSize],
  });
  // By hand: 10,000 words of about 150 bytes each are 1.5 MB; with 110 signs more each they are
  // past the 2,097,152 that a page may have, and the file of them, of 1.9 MB, is not.
  const boxes = Array.from({ length: 10_000 }, (_, at) => ({
    ...{ left: (at % 100) * 2, top: Math.floor(at / 100) * 4, width: 2, height: 4 },
  }));
  const layer = boxes.map((of) => ({ text: `A${'-'.repeat(110)}`, box: of, fontSize: 12 }));
  const child = layeredAs(
    [
      { number: 1, outcome: 'over_limit' },
      { number: 2, words: 10_000 },
    ],
    { 2: { version: 1, words: layer } },
  );
  const words = saw(boxes.map((of) => ['A', of, 90]));
  const given = { ...watched(child), ...engine(words) };
  assert.deepEqual(await read(part, given), { outcome: 'ready', pages: 2 });
  assert.deepEqual(
    lines.map((line) => JSON.parse(line) as Row).map(({ code, count, op }) => [code, count, op]),
    [
      ['layer.over_limit', 1, 'file.read'],
      ['layer.over_limit', 2, 'file.read'],
    ],
  );
  for (const id of part.pages) {
    const { source, words: kept, layer: issues } = await objectOf(textPageOf(id));
    assert.deepEqual([source, kept.length, issues], ['scan', 10_000, []]);
    assert.deepEqual([kept[0]?.text, kept[0]?.confidence], ['A', 0.9]);
  }
  assert.deepEqual([rowsOf('text_flag'), detailOf().layered], [[], 0]);
});

test('reading: a page scanned upside down gets turn_corrected 180, is redrawn, and its words read upright [LD-F-35]', async () => {
  const bytes = fileOf([page(long, { rotate: 180 })]);
  const part = await sealedPart(bytes, { pages: 1 });
  const [id] = part.pages;
  // The last lines of the page, which stand at its top as it was scanned. By hand: a line takes
  // 28 points, so that of the 18 lines the last 8 begin 72 + 10 x 28 - 14 = 338 points down.
  const upright: Rectangle = { left: 0, top: 939, width: 1_700, height: 1_261 };
  mask(id, { left: 0, top: 0, width: 1_700, height: 1_261 });
  const asked: unknown[] = [];
  const watching: Sandbox = {
    run: (child, run, taken) => {
      const { mode, pages } = run.input.request as { mode: string; pages?: { turn: number }[] };
      asked.push(pages === undefined ? mode : [mode, ...pages.map(({ turn }) => turn)]);
      return plain.run(child, run, taken);
    },
  };
  assert.deepEqual(await read(part, { pythonSandbox: watching }), { outcome: 'ready', pages: 1 });
  assert.deepEqual(asked, [['draw', 0], 'orient', ['draw', 180], 'read']);
  assert.equal(await textOf(id), long.slice(0, 10).join(' '));
  assert.deepEqual(saysOf(pageRows(part)[0] ?? {}).slice(0, 2), [180, 'scan']);
  assert.deepEqual(masksOf(id), [
    ['in_force', 'cheque', false, upright],
    ['replaced', 'cheque', false, { left: 0, top: 0, width: 1_700, height: 1_261 }],
  ]);
  assert.deepEqual([rawHashOf(id)], await pictureHashes(bytes, [[upright]], 180));
  const detail = (events()[0] as unknown[])[3] as Row;
  assert.deepEqual([detail.turned, detail.masks_moved], [1, 1]);

  // The turn stands: the page is drawn with it, and is not looked at again.
  asked.length = 0;
  server.sql(name, `UPDATE files.part SET state = 'waiting' WHERE id = '${part.part}'`);
  queuedStep(server, name, part.part, { kind: 'file.read' });
  assert.deepEqual(await read(part, { pythonSandbox: watching }), { outcome: 'ready', pages: 1 });
  assert.deepEqual(asked, [['draw', 180], 'read']);
  assert.equal(await textOf(id), long.slice(0, 10).join(' '));
  assert.equal(masksOf(id).length, 2);
  assert.equal(((events()[1] as unknown[])[3] as Row).turned, 0);
});

test('reading: a page on its side is turned by a quarter, its sides change places, and what stands upright is looked at once [LD-F-35, LD-F-37]', async () => {
  const part = await placed([page(long, { rotate: 90 }), page(long)], {
    sizes: [
      [2_200, 1_700],
      [1_700, 2_200],
    ],
  });
  const first = watched();
  assert.deepEqual(await read(part, first), { outcome: 'ready', pages: 2 });
  // The words of the file are asked for once more, as they lie on the page that was turned.
  assert.deepEqual(first.asked, [
    ...['draw 1:0 2:0', 'layer 1:0 2:0', 'orient', 'draw 1:270', 'layer 1:270', 'read'],
    ...['orient', 'read'],
  ]);
  assert.deepEqual(
    pageRows(part).map((row) => [row.turn_corrected, row.text_source]),
    [
      [270, 'text_layer'],
      [0, 'text_layer'],
    ],
  );
  assert.deepEqual(rowsOf('text_flag'), []);
  for (const id of part.pages) assert.equal(await textOf(id), long.join(' '));

  const second = watched();
  server.sql(name, `UPDATE files.part SET state = 'waiting' WHERE id = '${part.part}'`);
  queuedStep(server, name, part.part, { kind: 'file.read' });
  assert.deepEqual(await read(part, second), { outcome: 'ready', pages: 2 });
  assert.deepEqual(second.asked, ['draw 1:270 2:0', 'layer 1:270 2:0', 'read', 'read']);
});

test('reading: a page that was turned before its document was held is not looked at again, though no version has it [FR-P4-145, LD-F-35]', async () => {
  const part = await placed([small], { sizes: [smallSize] });
  server.sql(
    name,
    `UPDATE files.page SET turn_corrected = 180 WHERE id = '${part.pages[0] ?? ''}'`,
  );
  const turning = `def orientation_of(picture):\n    return {'orient_deg': 90, 'orient_conf': 9}\n`;
  const given = engine(`${saw([['BALANCE', box, 90]])}${turning}`);
  assert.deepEqual(await read(part, given), { outcome: 'ready', pages: 1 });
  assert.equal(pageRows(part)[0]?.turn_corrected, 180);
});

test('reading: the engine has to be sure of a turn with 5.0, and is not followed below that [LD-F-47]', async () => {
  const turns = (sure: number): string =>
    `def orientation_of(picture):\n    return {'orient_deg': 180, 'orient_conf': ${String(sure)}}\n` +
    `def words_of(picture):\n    return ''\n`;
  for (const [sure, turn] of [
    [4.999, 0],
    [5, 180],
  ] as const) {
    const part = await placed([small], { sizes: [smallSize] });
    assert.deepEqual(await read(part, engine(turns(sure))), { outcome: 'ready', pages: 1 });
    assert.equal(pageRows(part)[0]?.turn_corrected, turn, String(sure));
  }
});

test("reading: the clear bytes and the pictures exist only under the step's directory during the step and nowhere after [SR-P4-006]", async () => {
  // As many pages as stand in for the longest document.
  const part = await placed(Array<PdfPage>(50).fill(small), {
    sizes: Array<[number, number]>(50).fill(smallSize),
  });
  const seen: string[] = [];
  const inRun = (path: string): string[] =>
    readdirSync(path, { recursive: true, withFileTypes: true })
      .filter((one) => one.isFile())
      .map((one) => join(one.parentPath, one.name).slice(path.length + 1))
      .sort();
  const watching: Sandbox = {
    run: (child, run, taken) => {
      const found = copiesOf(marker, folder);
      const [, step = ''] =
        /^(.*\/sandbox\/[0-9a-f-]{36}\/[0-9a-f-]{36})\/file$/.exec(found[0] ?? '') ?? [];
      assert.deepEqual(found, [join(step, 'file')]);
      assert.ok(run.input.path.startsWith(`${step}/`));
      for (const path of inRun(step)) {
        assert.equal(statSync(join(step, path)).mode & 0o777, 0o600, path);
        assert.equal(statSync(join(step, path, '..')).mode & 0o777, 0o700, path);
      }
      const { mode } = run.input.request as { mode: string };
      if (mode !== 'read') seen.push(`${mode}: ${inRun(step).join(' ')}`);
      return plain.run(child, run, taken);
    },
  };
  assert.deepEqual(
    await read(part, { pythonSandbox: watching, ...engine(saw([['BALANCE', box, 90]])) }),
    { outcome: 'ready', pages: 50 },
  );
  // Ten pages at once, and each of them goes once it is read.
  const raw = (from: number, to: number): string =>
    Array.from({ length: to - from + 1 }, (_, at) => `pages/${String(from + at)}.raw`)
      .sort()
      .join(' ');
  assert.equal(seen[0], 'draw: file');
  assert.equal(seen[1], `layer: file ${raw(1, 10)}`);
  assert.equal(seen[2], `orient: file ${raw(1, 10)} pic/1.raw`);
  assert.equal(seen[3], `orient: file ${raw(2, 10)} pic/2.raw`);
  assert.equal(seen[12], 'draw: file');
  assert.equal(seen[13], `layer: file ${raw(11, 20)}`);
  assert.equal(seen[14], `orient: file ${raw(11, 20)} pic/11.raw`);
  assert.equal(seen[59], 'orient: file pages/50.raw pic/50.raw');
  assert.equal(seen.length, 60);
  assert.deepEqual(copiesOf(marker, folder), []);
  assert.deepEqual(readdirSync(sandboxRoot), []);
});

test('reading: pages are drawn together up to 200 megapixels, and one of 100 alone when it has to be [LD-F-26]', async () => {
  // By hand: two of 90 megapixels are 180, and a third would be 270.
  const large: [number, number][] = Array.from({ length: 3 }, () => [9_000, 10_000]);
  const part = await placed(
    Array.from({ length: 3 }, () => ({ box: '0 0 3240 3600' })),
    { sizes: large },
  );
  const drawn: number[][] = [];
  const watching: Sandbox = {
    run: (child, run, taken) => {
      const { mode, pages = [] } = run.input.request as {
        mode: string;
        pages?: { number: number }[];
      };
      if (mode === 'draw') drawn.push(pages.map(({ number }) => number));
      return plain.run(child, run, taken);
    },
  };
  const given = { pythonSandbox: watching, ...engine(saw([])) };
  assert.deepEqual(await read(part, given), { outcome: 'ready', pages: 3 });
  assert.deepEqual(drawn, [[1, 2], [3]]);
});

test('reading: a drawing child that fails, a reading child that fails and a key service that is down each leave the part unread: failed or retried, never ready [SR-P4-007]', async () => {
  const failing: [string, () => Partial<ReadPorts>, unknown[]][] = [
    [
      ...(['drawing', () => ({ pageDrawChild: childOf('process.exit(1)') })] as const),
      [['file.read.failed', 'crashed']],
    ],
    [
      ...([
        'drawing refused',
        () => ({
          pageDrawChild: childOf(
            `import { writeFileSync } from 'node:fs';
             writeFileSync(process.argv[3] + '/answer.json', '{"version":1,"outcome":"refused","reason":"broken"}');`,
          ),
        }),
      ] as const),
      [['file.read.failed', 'broken']],
    ],
    [
      ...(['reading', () => engine('def words_of(picture):\n    os._exit(1)\n' + noTurn)] as const),
      [['file.read.failed', 'crashed']],
    ],
    [
      ...(['turning', () => engine('def orientation_of(picture):\n    os._exit(1)\n')] as const),
      [['file.read.failed', 'crashed']],
    ],
    [
      ...(['refused', () => engine('def words_of(picture):\n    return None\n' + noTurn)] as const),
      [['file.read.failed', 'engine_failed']],
    ],
  ];
  for (const [what, ports, expected] of failing) {
    lines.length = 0;
    const part = await placed([small], { sizes: [smallSize] });
    assert.deepEqual(await read(part, ports()), { outcome: 'failed', isLast: false }, what);
    assert.deepEqual(stageOf(part), ['failed', 1, 'worker_failed'], what);
    assert.equal(stepOf(part), 'ready 1 later', what);
    assert.equal(waitsFor(part, 40, 60), 't', what);
    assert.deepEqual(codes(), expected, what);
    assert.deepEqual(
      events().at(-1),
      ['file.read_failed', 'done', part.part, { reason: 'worker_failed', attempt: 1 }],
      what,
    );
    // Read by children that work, it is as if nothing had been.
    assert.deepEqual(await read(part, engine(saw([]))), { outcome: 'ready', pages: 1 }, what);
    assert.deepEqual(stageOf(part), ['ready', 0, null], what);
  }

  lines.length = 0;
  const part = await placed([page(text[0] ?? [])]);
  keys.refusal = 'unavailable';
  assert.deepEqual(await read(part), { outcome: 'again' });
  keys.refusal = null;
  hashKeys.refusal = 'unavailable';
  assert.deepEqual(await read(part), { outcome: 'again' });
  hashKeys.refusal = 'not_found';
  assert.deepEqual(await read(part), { outcome: 'again' });
  assert.deepEqual(codes(), Array(3).fill('file.read.keys_unavailable'));
  assert.equal(stepOf(part), 'ready 0 later');
  assert.equal(waitsFor(part, 270, 300), 't');
  assert.deepEqual(stageOf(part), ['reading', 0, null]);
  assert.equal(events().filter((event) => (event as unknown[])[2] === part.part).length, 0);
  hashKeys.refusal = null;
  assert.deepEqual(await read(part), { outcome: 'ready', pages: 1 });
});

test('reading: a key that is not had for the second page discards the words of the first, and so does a store that fails [SR-P4-007]', async () => {
  const part = await placed([small, small], { sizes: [smallSize, smallSize] });
  const words = engine(saw([['BALANCE', box, 90]]));
  let asked = 0;
  const noSecond: ReadPorts['keys'] = {
    ...keys,
    release: (named) => keys.release(named),
    openKey: (named) => keys.openKey(named),
    newKey: (named) =>
      (asked += 1) === 2
        ? Promise.resolve({ ok: false, reason: 'unavailable' })
        : keys.newKey(named),
  };
  assert.deepEqual(await read(part, { ...words, keys: noSecond }), { outcome: 'again' });
  assert.equal(asked, 2);
  await nothingRead();

  let puts = 0;
  const full: ObjectStore = {
    ...store,
    put: (...given) =>
      (puts += 1) === 2 ? Promise.reject(new ObjectStoreError('io')) : store.put(...given),
  };
  assert.deepEqual(await read(part, { ...words, store: full }), { outcome: 'again' });
  assert.equal(puts, 2);
  await nothingRead();
  assert.deepEqual(codes(), ['file.read.keys_unavailable', 'file.read.storage_unavailable']);
  assert.deepEqual([stageOf(part), stepOf(part)], [['reading', 0, null], 'ready 0 later']);
  assert.equal(waitsFor(part, 270, 300), 't');
  assert.deepEqual(events(), []);
  assert.deepEqual(await read(part, words), { outcome: 'ready', pages: 2 });
});

test('reading: a child killed on page 2 of 3 leaves no text version and no object; three failures leave the part failed and the step failed [ST-P4-010]', async () => {
  // The second page alone is 300 points wide.
  const pages = [small, { box: '0 0 108 144' }, small];
  const part = await placed(pages, { sizes: [smallSize, [300, 400], smallSize] });
  const seen: string[] = [];
  const dying = engine(
    `import signal\ndef words_of(picture):\n    if picture.width == 300:\n        os.kill(os.getpid(), signal.SIGKILL)\n` +
      `    return ${JSON.stringify([5, 1, 1, 1, 1, 1, 10, 20, 60, 20, 90, 'BALANCE'].join('\t'))}\n${noTurn}`,
  );
  const watched: ObjectStore = {
    ...store,
    put: (...given) => {
      seen.push('put');
      return store.put(...given);
    },
  };
  for (const attempt of [1, 2, 3]) {
    assert.deepEqual(await read(part, { ...dying, store: watched }), {
      ...{ outcome: 'failed', isLast: attempt === 3 },
    });
    assert.deepEqual(stageOf(part), ['failed', attempt, 'worker_failed']);
    assert.equal(seen.length, attempt, 'the words of the first page were not sealed');
    await nothingRead();
  }
  assert.equal(stepOf(part), 'failed 3');
  assert.deepEqual(
    (events() as unknown[][]).map((event) => (event[3] as Row).attempt),
    [1, 2, 3, 3],
  );
  // Another reading that is asked for changes nothing: a person has to look.
  queuedStep(server, name, part.part, { kind: 'file.read' });
  lines.length = 0;
  assert.deepEqual(await read(part), { outcome: 'needs_person' });
  assert.deepEqual(stageOf(part), ['failed', 3, 'worker_failed']);
  assert.deepEqual(events().at(-1), ['file.read_failed', 'failed', part.part, null]);
});

test('reading: a reader of another version, a page of another size and an answer that cannot be are failures, counted [SR-P4-007]', async () => {
  // The model of another day, which the child is asked for with one of its two questions.
  const otherReader = ['file.read.reader_version', 'other'];
  const otherVersionTo = (mode: string): string =>
    `${saw([])}import json, sys\nwith open(sys.argv[1] + '/request.json') as asked:\n` +
    `    if json.load(asked)['mode'] == '${mode}':\n` +
    `        reader_version = lambda: 'rd1-tess5.5.4-eng00000000-osd9cf5d576'\n`;
  const outside = saw([['OUT', { ...box, left: 150 }, 90]]);
  const cases: [string, Partial<ReadPorts>, [number, number], unknown][] = [
    ['turn version', engine(otherVersionTo('orient')), smallSize, otherReader],
    ['word version', engine(otherVersionTo('read')), smallSize, otherReader],
    ['size', {}, [200, 401], ['page.size_differs', 'other_size']],
    ['box', engine(outside), smallSize, ['file.read.failed', 'answer_malformed']],
    ['count', { readChild: readAs('count') }, smallSize, ['file.read.failed', 'answer_malformed']],
    ['link', { readChild: readAs('link') }, smallSize, ['file.read.failed', 'answer_malformed']],
    ['area', { readChild: readAs('area') }, smallSize, ['file.read.failed', 'answer_malformed']],
    ['mode', { readChild: readAs('mode') }, smallSize, ['file.read.failed', 'answer_malformed']],
    [
      ...(['drawing', { pageDrawChild: drawnAs('surveyed') }] as const),
      ...([smallSize, ['file.read.failed', 'answer_malformed']] as const),
    ],
    [
      ...(['picture', { pageDrawChild: drawnAs('link') }] as const),
      ...([smallSize, ['file.read.failed', 'answer_malformed']] as const),
    ],
    [
      ...(['page', { pageDrawChild: drawnAs('other') }] as const),
      ...([smallSize, ['file.read.failed', 'answer_malformed']] as const),
    ],
  ];
  for (const [what, ports, size, code] of cases) {
    lines.length = 0;
    const part = await placed([small], { sizes: [size] });
    assert.deepEqual(await read(part, ports), { outcome: 'failed', isLast: false }, what);
    assert.deepEqual(codes(), [code], what);
    assert.deepEqual(stageOf(part), ['failed', 1, 'worker_failed'], what);
  }
  assert.deepEqual(rowsOf('text_page'), []);
});

/**
 * A child in place of the one that reads: it tells of a word too many, leaves a link under the
 * name of the words, proposes what lies outside the page, or answers what was not asked.
 */
function readAs(what: 'count' | 'link' | 'area' | 'mode'): Child {
  const version = { version: 1, readerVersion };
  const upright = { ...version, outcome: 'unoriented', reason: 'too_few_characters' };
  const line = { block: 1, paragraph: 1, line: 1 };
  const words = { version: 1, words: [{ number: 1, text: 'A', box, confidence: 0.9, line }] };
  const area = { left: 0, top: 399, width: 200, height: 2 };
  const read = { ...version, outcome: 'read', meanConfidence: 0.9, inkShare: 0.1 };
  const answer = {
    count: { ...read, words: 2 },
    link: { ...read, words: 1 },
    area: { ...version, outcome: 'proposed', proposals: [{ kind: 'cheque', area }] },
    mode: upright,
  }[what];
  return childOf(
    `import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
     const [input, output] = process.argv.slice(2);
     const isTurn = JSON.parse(readFileSync(input + '/request.json', 'utf8')).mode === 'orient';
     const words = ${JSON.stringify(JSON.stringify({ ...words, notRead: [] }))};
     writeFileSync(output + '/there', words);
     if (!isTurn && ${String(what === 'link')}) symlinkSync(output + '/there', output + '/words.json');
     if (!isTurn && ${String(what === 'count')}) writeFileSync(output + '/words.json', words);
     writeFileSync(
       output + '/answer.json',
       isTurn ? ${JSON.stringify(JSON.stringify(upright))} : ${JSON.stringify(JSON.stringify(answer))},
     );`,
  );
}

/** A child in place of the one that draws, whose answer is of a survey, a link or another page. */
function drawnAs(what: 'surveyed' | 'link' | 'other'): Child {
  const number = what === 'other' ? 2 : 1;
  const size = { number, width: 200, height: 400 };
  const version = { version: 1, drawingVersion: 'pd1-pdfium8216-pil13.0.0' };
  const answer =
    what === 'surveyed'
      ? { ...version, outcome: what, kind: 'pdf', pages: [size] }
      : { ...version, outcome: 'drawn', pages: [{ ...size, channels: 3, bytes: 240_000 }] };
  return childOf(
    `import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
     const output = process.argv[3];
     mkdirSync(output + '/pages');
     const path = output + '/pages/000${String(number)}.raw';
     if (${String(what === 'link')}) {
       writeFileSync(output + '/there', Buffer.alloc(240000, 255));
       symlinkSync(output + '/there', path);
     } else writeFileSync(path, Buffer.alloc(240000, 255));
     writeFileSync(output + '/answer.json', ${JSON.stringify(JSON.stringify(answer))});`,
  );
}

test('reading: a document whose object is gone waits uncounted, and one whose bytes are withheld or changed has failed [SR-P4-007]', async () => {
  const cases: [string, string, ReadOutcome, unknown][] = [
    [
      ...(['gone', 'bytes'] as const),
      ...([{ outcome: 'again' }, ['file.read.object_missing', 'lost']] as const),
    ],
    [
      ...(['key', 'key'] as const),
      ...([{ outcome: 'again' }, ['file.read.object_missing', 'not_found']] as const),
    ],
    [
      ...(['withheld', 'state'] as const),
      { outcome: 'failed', isLast: false },
      ['file.read.object_unreadable', 'withheld'],
    ],
    [
      ...(['changed', 'hash'] as const),
      { outcome: 'failed', isLast: false },
      ['file.read.object_unreadable', 'integrity'],
    ],
  ];
  for (const [what, how, expected, code] of cases) {
    lines.length = 0;
    const part = await placed([small], { sizes: [smallSize] });
    const row = `UPDATE files.stored_object SET %s WHERE id = '${part.ofPart}'`;
    if (how === 'bytes') {
      rmSync(storeRoot, { recursive: true });
      mkdirSync(storeRoot);
    }
    if (how === 'key') keys.held = [];
    if (how === 'state') server.sql(name, row.replace('%s', `state = 'withheld'`));
    if (how === 'hash') {
      server.sql(name, row.replace('%s', `content_hash = '\\x${'00'.repeat(32)}'`));
    }
    assert.deepEqual(await read(part), expected, what);
    assert.deepEqual(codes(), [code], what);
    const wait = expected.outcome === 'again' ? 300 : 60;
    assert.equal(waitsFor(part, wait - 20, wait), 't', what);
  }
  assert.deepEqual(rowsOf('text_page'), []);
});

test('reading: a page that is masked while its document is read gives no word: the reading comes again, uncounted, with the mask [FR-P4-144]', async () => {
  const part = await placed([page(text[0] ?? [])]);
  const [id] = part.pages;
  let isMasked = false;
  const meanwhile: ObjectStore = {
    ...store,
    put: (...given) => {
      if (!isMasked) mask(id, { left: 0, top: 230, width: 1_700, height: 1_970 });
      isMasked = true;
      return store.put(...given);
    },
  };
  assert.deepEqual(await read(part, { store: meanwhile }), { outcome: 'again' });
  await nothingRead();
  assert.deepEqual([stageOf(part), stepOf(part)], [['reading', 0, null], 'ready 0 later']);
  assert.deepEqual([events(), lines], [[], []]);
  assert.deepEqual(await read(part), { outcome: 'ready', pages: 1 });
  assert.equal(await textOf(id), text[0]?.[0]);
});

/** The store, which does this before it takes the first object. */
function storeAfter(act: () => void): { store: ObjectStore } {
  let isDone = false;
  const put: ObjectStore['put'] = (...given) => {
    if (!isDone) act();
    isDone = true;
    return store.put(...given);
  };
  return { store: { ...store, put } };
}

test('reading: a proposal that is confirmed while its document is read has the reading come again, uncounted, with the mask [LD-F-72, FR-P4-144]', async () => {
  const part = await placed(pagesOf(2));
  const [, second] = part.pages;
  const low = { left: 0, top: 230, width: 1_700, height: 1_970 };
  mask(second, low, 'proposed');
  const meanwhile = storeAfter(() => {
    server.sql(
      name,
      `UPDATE files.page_mask SET state = 'in_force' WHERE page_id = '${second ?? ''}';
       UPDATE files.page SET mask_state = 'in_force', version = version + 1 WHERE id = '${second ?? ''}'`,
    );
  });
  assert.deepEqual(await read(part, meanwhile), { outcome: 'again' });
  await nothingRead();
  assert.deepEqual([stageOf(part), stepOf(part)], [['reading', 0, null], 'ready 0 later']);
  assert.deepEqual([events(), lines], [[], []]);
  assert.deepEqual(await read(part), { outcome: 'ready', pages: 2 });
  assert.equal(await textOf(second), text[1]?.[0]);
});

test('reading: a document that is removed while it is read is left alone, whether its reading came to an end or failed [LD-F-72, FR-P4-010, ST-P4-024]', async () => {
  for (const more of [{}, engine(`${noTurn}def words_of(picture):\n    raise ValueError\n`)]) {
    const part = await placed(pagesOf(2));
    const remove = (): void => {
      server.sql(name, `UPDATE files.part SET state = 'removed' WHERE id = '${part.part}'`);
    };
    const halves = halvesFor(part);
    let extensions = 0;
    const removed: TestHalves = {
      ...halves,
      extend: () => {
        // While the first page is read: its document is drawn already.
        if ((extensions += 1) === 3) remove();
        return halves.extend();
      },
    };
    lines.length = 0;
    assert.deepEqual(await read(part, more, removed), { outcome: 'not_now' });
    assert.deepEqual(stageOf(part), ['removed', 0, null]);
    assert.deepEqual([rowsOf('text_version'), rowsOf('text_page')], [[], []]);
    assert.equal(
      server.sql(name, `SELECT count(*) FROM queue.step WHERE subject_id = '${part.part}'`),
      '0',
    );
    assert.ok(!codes().includes('file.read.crashed'));
    assert.deepEqual(events(), []);
  }
  // The clear objects of the two documents, and nothing of a page.
  assert.equal((await store.list()).length, 2);
});

test('reading: a document whose kind nobody knows is left as it is, uncounted, and the log says so [LD-F-72, SR-P4-007]', async () => {
  const part = await placed([small], { sizes: [smallSize], kind: null });
  assert.deepEqual(await read(part), { outcome: 'not_now' });
  assert.deepEqual(codes(), ['file.read.kind_unknown']);
  assert.deepEqual(stageOf(part), ['waiting', 0, null]);
  assert.deepEqual(events(), []);
  // One that is its whole file is of the kind of the file.
  const old = await placed([small], { sizes: [smallSize], kind: null });
  server.sql(name, `UPDATE files.received_file SET file_kind = 'pdf' WHERE id = '${old.file}'`);
  assert.deepEqual(await read(old, engine(saw([]))), { outcome: 'ready', pages: 1 });
});

test('reading: a document of another kind of pages, of no kind that has any, and one that is handled otherwise [FR-P4-010, ST-P4-024]', async () => {
  const picture = await sealedPart(
    Buffer.concat([
      png({
        width: 30,
        height: 20,
        colourType: 0,
        rows: Array.from({ length: 20 }, () => Array<number>(30).fill(255)),
      }),
      Buffer.from(marker),
    ]),
    { pages: 1, kind: 'png', sizes: [[30, 20]] },
  );
  const { asked, pythonSandbox } = watched();
  const without = { pythonSandbox, ...engine(saw([])) };
  assert.deepEqual(await read(picture, without), { outcome: 'ready', pages: 1 });
  // A picture has no words beside it.
  assert.deepEqual(asked, ['draw 1:0', 'orient', 'read']);

  const table = await placed([small], { sizes: [smallSize], kind: 'csv' });
  assert.deepEqual(await read(table), { outcome: 'failed', isLast: false });
  assert.deepEqual(codes(), [['file.read.failed', 'other_kind']]);

  const done = await placed([small], { sizes: [smallSize], state: 'ready' });
  const before = events().length;
  assert.deepEqual(await read(done), { outcome: 'not_now' });
  assert.deepEqual(stageOf(done), ['ready', 0, null]);
  assert.equal(
    server.sql(name, `SELECT count(*) FROM queue.step WHERE subject_id = '${done.part}'`),
    '0',
  );
  assert.equal(events().length, before);
});

test('reading: a lease that ended while a child ran or before the end stores nothing, and the next step reads the document [LD-F-19]', async (t) => {
  const words = engine(saw([['BALANCE', box, 90]]));
  const gone = { outcome: 'not_stored', because: 'gone' };
  const nothingMore = async (documents: number): Promise<void> => {
    assert.deepEqual([rowsOf('text_version'), rowsOf('text_page')], [[], []]);
    assert.deepEqual([(await store.list()).length, keys.held.length], [documents, documents]);
  };
  t.mock.timers.enable({ apis: ['setInterval'] });
  for (const [at, mode] of ['draw', 'orient', 'read'].entries()) {
    const part = await placed([small], { sizes: [smallSize] });
    const halves = halvesFor(part);
    const after: string[] = [];
    const ending: Sandbox = {
      run: (child, run, taken) => {
        const asked = (run.input.request as { mode: string }).mode;
        after.push(asked);
        if (asked === mode) {
          halves.endLease();
          t.mock.timers.tick(30_000);
        }
        return plain.run(child, run, taken);
      },
    };
    assert.deepEqual(await read(part, { ...words, pythonSandbox: ending }, halves), gone, mode);
    assert.equal(after.at(-1), mode);
    await nothingMore(at + 1);
  }
  t.mock.timers.reset();
  // After the words were sealed: nothing of them is kept.
  const part = await placed([small], { sizes: [smallSize] });
  const halves = halvesFor(part);
  const late: ObjectStore = {
    ...store,
    put: async (...given) => {
      const answer = await store.put(...given);
      halves.endLease();
      return answer;
    },
  };
  assert.deepEqual(await read(part, { ...words, store: late }, halves), gone);
  await nothingMore(4);
  assert.deepEqual(events(), []);
  assert.deepEqual(await read(part, words), { outcome: 'ready', pages: 1 });
  assert.deepEqual(await read(part, words, halves), { outcome: 'not_opened', because: 'gone' });
});

test('reading: when nobody knows whether the words were kept their objects stay; when no commit was asked for they go [FR-P4-012, SR-P4-007]', async () => {
  const words = engine(saw([['BALANCE', box, 90]]));
  const part = await placed([small], { sizes: [smallSize] });
  const refusing: TestHalves = {
    ...halvesFor(part),
    store: () => Promise.reject(new Error('invented')),
  };
  assert.deepEqual(await read(part, words, refusing), { outcome: 'crashed' });
  await nothingRead();
  const halves = halvesFor(part);
  let extensions = 0;
  const early: TestHalves = {
    ...halves,
    // After the object, the drawing, the turn and the words, before the seal.
    extend: () =>
      (extensions += 1) === 5 ? Promise.reject(new DatabaseError('gone')) : halves.extend(),
  };
  assert.deepEqual(await read(part, words, early), { outcome: 'crashed' });
  await nothingRead();
  const last = halvesFor(part);
  const lost: TestHalves = {
    ...last,
    store: async (...given) => {
      await last.store(...given);
      throw new DatabaseError('gone');
    },
  };
  assert.deepEqual(await read(part, words, lost), { outcome: 'crashed' });
  assert.deepEqual(codes(), Array(3).fill('file.read.crashed'));
  assert.equal(await textOf(part.pages[0]), 'BALANCE');
});

test('reading: an object and a directory that cannot be removed are told in the log [SR-P4-006]', async () => {
  const part = await placed([small, small], { sizes: [smallSize, smallSize] });
  let asked = 0;
  const stuck: ReadPorts['keys'] = {
    ...keys,
    newKey: (named) =>
      (asked += 1) === 2
        ? Promise.resolve({ ok: false, reason: 'unavailable' })
        : keys.newKey(named),
    release: () => Promise.resolve({ ok: false, reason: 'unavailable' }),
  };
  const words = engine(saw([['BALANCE', box, 90]]));
  assert.deepEqual(await read(part, { ...words, keys: stuck }), { outcome: 'again' });
  assert.deepEqual(codes(), ['file.read.object_not_removed', 'file.read.keys_unavailable']);

  // A file in the place of the step's directory once the last picture is read: no user can take
  // a directory out of it, an administrator neither.
  lines.length = 0;
  let inTheWay = '';
  const blocking: ObjectStore = {
    ...store,
    put: (...given) => {
      const [step = ''] = readdirSync(sandboxRoot);
      inTheWay = join(sandboxRoot, step);
      rmSync(inTheWay, { recursive: true });
      writeFileSync(inTheWay, '');
      return store.put(...given);
    },
  };
  const other = await placed([small], { sizes: [smallSize] });
  try {
    assert.deepEqual(await read(other, { ...words, store: blocking }), {
      ...{ outcome: 'ready', pages: 1 },
    });
  } finally {
    rmSync(inTheWay, { force: true });
  }
  assert.deepEqual(codes(), ['file.read.directory_not_removed']);
});

test('reading: the document of a firm that is suspended waits, and without the permission to upload its step has failed; neither changes it [FR-P4-010, ADR-014]', async () => {
  const suspended = `UPDATE identity.firm SET state = 'suspended_contract' WHERE id = '${firmA}'`;
  const active = `UPDATE identity.firm SET state = 'active' WHERE id = '${firmA}'`;
  const gone = `CREATE TABLE public.kept AS SELECT * FROM identity.role_permission; DELETE FROM identity.role_permission;`;
  const back = `INSERT INTO identity.role_permission SELECT * FROM public.kept; DROP TABLE public.kept;`;
  for (const [change, undo, outcome] of [
    [suspended, active, 'again'],
    [gone, back, 'denied'],
  ] as const) {
    for (const when of ['begin', 'put'] as const) {
      const part = await placed([small], { sizes: [smallSize] });
      const before = [(await store.list()).length, keys.held.length];
      const changing: ObjectStore = {
        ...store,
        put: (...given) => {
          server.sql(name, change);
          return store.put(...given);
        },
      };
      if (when === 'begin') server.sql(name, change);
      lines.length = 0;
      try {
        const ports = {
          ...engine(saw([['BALANCE', box, 90]])),
          ...(when === 'put' && { store: changing }),
        };
        assert.deepEqual(await read(part, ports), { outcome }, `${outcome} ${when}`);
      } finally {
        server.sql(name, undo);
      }
      assert.deepEqual(stageOf(part), [when === 'begin' ? 'waiting' : 'reading', 0, null]);
      assert.deepEqual([(await store.list()).length, keys.held.length], before);
      if (outcome === 'again') {
        assert.equal(waitsFor(part, 870, 900), 't');
        assert.deepEqual([events(), lines], [[], []]);
      } else {
        assert.equal(stepOf(part), 'failed 3');
        assert.deepEqual(events().at(-1), ['file.read_failed', 'failed', part.part, null]);
        assert.deepEqual(codes(), [['file.read.failed', 'not_permitted']]);
      }
    }
  }
  assert.deepEqual(rowsOf('text_page'), []);
});

test('reading: the job asks for the key of the document and for one of its own for each page, all of the practice [SR-P4-024]', async () => {
  const part = await placed([small, small], { sizes: [smallSize, smallSize] });
  const job = server.sql(name, 'SELECT id FROM identity.job');
  keys.requests.length = 0;
  await read(part, engine(saw([['BALANCE', box, 90]])));
  assert.deepEqual(
    keys.requests.map(({ asked, named }) => [
      ...[asked, named.firm, named.practice, named.actor, named.reason],
    ]),
    [
      ['open', firmA, a1, { job }, 'read'],
      ['new', firmA, a1, { job }, 'write'],
      ['new', firmA, a1, { job }, 'write'],
    ],
  );
});

test('reading: file.read on the generic path answers conflict and logs file.read.wrong_runner [LD-F-63]', async () => {
  const { dispatchStep } = dispatcher({ registry, database: jobs, logger });
  const part = newPart(server, name);
  const mark = (scope: string): string =>
    server.sql(name, `UPDATE identity.role_permission SET scope_mark = '${scope}'`);
  mark('firm');
  try {
    const answer = await dispatchStep(takenStep(server, name, part.part, { kind: 'file.read' }));
    assert.deepEqual(answer, { outcome: 'failed', because: 'refused' });
  } finally {
    mark('assigned');
  }
  assert.deepEqual(codes(), ['file.read.wrong_runner', 'operation.refused']);
  assert.equal((JSON.parse(lines[1] ?? '') as Row).answer, 'conflict');
  assert.deepEqual(stageOf(part), ['waiting', 0, null]);
});

test('reading: one drawing has a minute and 2 GiB, one look at the words of a file a minute and 1 GiB, one reading a minute and 1.5 GiB, and each four processes [LD-F-32]', () => {
  assert.deepEqual(pageDrawLimits, {
    ...{ seconds: 60, memoryBytes: 2_147_483_648, processes: 4 },
    ...{ outputBytes: 300_000_000, answerBytes: 131_072 },
  });
  assert.deepEqual(pageLayerLimits, {
    ...{ seconds: 60, memoryBytes: 1_073_741_824, processes: 4 },
    ...{ outputBytes: 20_971_520, answerBytes: 131_072 },
  });
  assert.deepEqual(pageReadLimits, {
    ...{ seconds: 60, memoryBytes: 1_610_612_736, processes: 4 },
    ...{ outputBytes: 2_097_152, answerBytes: 16_384 },
  });
});
