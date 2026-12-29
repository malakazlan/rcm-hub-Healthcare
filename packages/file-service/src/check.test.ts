import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { catalogue, rows, stepKindList, stepKindRows, stepKinds } from '@rcm/catalogue';
import { DatabaseError, openDatabase, type Database, type StepDatabase } from '@rcm/data';
import { dispatcher, unrecordedTo, type Dispatcher } from '@rcm/dispatcher';
import { limits, refusals, type RefusalReason } from '@rcm/file-child-contract';
import { createLogger } from '@rcm/logger';
import { directoryStore, ObjectStoreError, type ObjectStore } from '@rcm/object-store';
import { plainSandbox, type Child, type Sandbox } from '@rcm/sandbox';
import { testSignature, type ScanAnswer, type Scanner } from '@rcm/scanner';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import {
  checkFile,
  fileActions,
  fileCheckLimits,
  fileOperations,
  placeNotKnown,
  type CheckOutcome,
  type CheckPorts,
  type KeyName,
  type ScannerCounters,
} from './index.ts';
import { unsealed } from './file-service.ts';
import { pdfOf, pngOf, zipOf, type Packed } from './test-support/content.ts';
import { halvesOf, type TestHalves } from './test-support/halves.ts';
import { memoryKeys, type MemoryKeys } from './test-support/memory-keys.ts';
import { memoryHashKeys, testQuarantine } from './test-support/quarantine.ts';
import { scannerInContainer } from './test-support/scanner.ts';
import { jobLogin } from './test-support/stages.ts';
import { a1, firmA, people, tokenOf, uploadsSql } from './test-support/uploads.ts';

/** In the clear bytes of every file of these tests, and in nothing else on this machine. */
const marker = `INVENTED-${randomUUID()}`;
const words = Buffer.from(testSignature.marker).toString('latin1');

const server = startServer();
const container = scannerInContainer();
const folder = mkdtempSync(join(tmpdir(), 'rcm-check-'));
const [storeRoot, quarantineRoot, sandboxRoot, programs] = [
  ...['store', 'quarantine', 'sandbox', 'programs'].map((name) => join(folder, name)),
] as [string, string, string, string];
for (const path of [storeRoot, quarantineRoot, sandboxRoot, programs]) mkdirSync(path);

const lines: string[] = [];
const logger = createLogger({ service: 'test', build: 'dev' }, (line) => void lines.push(line));
let name: string;
let db: Database;
let jobs: StepDatabase;
let dispatch: Dispatcher['dispatch'];
const store = directoryStore(storeRoot);

interface TestKeys extends MemoryKeys {
  release: CheckPorts['keys']['release'];
  released: string[];
}
let keys: TestKeys;
function freshKeys(): TestKeys {
  const memory = memoryKeys();
  const released: string[] = [];
  const release: TestKeys['release'] = ({ reference }) => {
    released.push(reference);
    memory.held = memory.held.filter((one) => one.reference !== reference);
    return Promise.resolve({ ok: true });
  };
  return Object.assign(memory, { released, release });
}

const plain = plainSandbox({ root: sandboxRoot });
/** The kernel counts every process of the user, the ones outside the run too. */
const childLimits = { ...fileCheckLimits, processes: 4096 };
const worker = join(import.meta.dirname, '../../../workers/file-check/src/main.ts');
const fileCheckChild: Child = {
  program: ['node', '--disable-wasm-trap-handler', '--disable-proto=throw', worker],
  code: [],
};
/** A child whose program is this text, with its two directories as `input` and `output`. */
function childOf(text: string): Child {
  const path = join(programs, `${randomUUID()}.mjs`);
  writeFileSync(
    path,
    `import { lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
     const [input, output] = process.argv.slice(2);
     const size = statSync(input + '/file').size;
     const answer = (value) => writeFileSync(output + '/answer.json', JSON.stringify(value));
     const accepted = { version: 1, outcome: 'accepted', size };
     ${text}`,
  );
  return { program: ['node', '--disable-wasm-trap-handler', path], code: [programs] };
}

before(async () => {
  name = await productDatabase(server);
  server.sql(name, uploadsSql);
  const registry = catalogue(
    fileOperations({
      ...{ store, hashKeys: memoryHashKeys(), quarantine: testQuarantine(quarantineRoot), logger },
      // Those of the test that runs.
      keys: {
        newKey: (named) => keys.newKey(named),
        openKey: (named) => keys.openKey(named),
      },
      ...{ acceptedHashes: null, whereFrom: placeNotKnown },
    }),
    fileActions,
  );
  assert.ok(registry.ok, registry.ok ? '' : registry.problems.join('\n'));
  const kinds = stepKindList(
    stepKinds,
    tables.map((table) => table.name),
  );
  await bringRows(server, name, { ...rows(registry), stepKinds: stepKindRows(kinds) });
  const pooler = await productPooler(server);
  const opened = (login: string) =>
    openDatabase({
      ...{ connectionString: pooler.url(name, login), tables, connections: 3 },
      onUnrecorded: unrecordedTo(logger),
    });
  db = opened('rcm_application');
  jobs = opened(jobLogin);
  dispatch = dispatcher({ registry, database: db, logger }).dispatch;
  await container.start();
});
beforeEach(() => {
  lines.length = 0;
  keys = freshKeys();
  server.sql(
    name,
    `DELETE FROM files.part; DELETE FROM files.refused_file_record;
     DELETE FROM files.received_file; DELETE FROM files.received_file_live_key;
     DELETE FROM files.upload; DELETE FROM files.stored_object;
     DELETE FROM queue.step; DELETE FROM identity.job_practice; DELETE FROM identity.job;
     DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record; DELETE FROM audit.event;`,
  );
  rmSync(storeRoot, { recursive: true, force: true });
  mkdirSync(storeRoot);
});
/** The files under these directories that hold the marker (SR-P4-006). */
const clearCopies = (...directories: string[]): string => {
  try {
    // Given the marker by its input: another program can write down the arguments of this one.
    return execFileSync('grep', ['-rlsF', '-f', '-', '--', ...directories], {
      ...{ input: marker, encoding: 'utf8' },
    });
  } catch (error) {
    // It ends with 1 when it finds nothing, and with 2 when a file went while it looked.
    return (error as { stdout: string }).stdout;
  }
};
afterEach(() => {
  assert.equal(clearCopies(tmpdir()), '', 'a clear copy is left');
  assert.deepEqual(readdirSync(sandboxRoot), []);
  const log = lines.join('');
  for (const secret of [marker, 'invented', 'RcmHub', storeRoot, sandboxRoot]) {
    assert.ok(!log.includes(secret), `the log holds ${secret}`);
  }
});
after(async () => {
  container.remove();
  await db.end();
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
const stageOf = (file: string): unknown[] => {
  const row = rowsOf('received_file').find(({ id }) => id === file);
  return row === undefined ? [] : [row.state, row.failed_attempts, row.reason, row.file_kind];
};
const events = (): unknown[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(json_build_array(e.action, e.outcome, r.subject_id, e.detail) ORDER BY e.id), '[]')
         FROM audit.event e
         JOIN audit.identity_record r ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier
        WHERE e.action IN ('file.checked', 'file.refused', 'file.check_failed', 'file.check_waiting')`,
    ),
  ) as unknown[];
/** The steps of the file: how often each failed, and whether it waits. */
const stepsOf = (file: string): string =>
  server.sql(
    name,
    `SELECT string_agg(state || ' ' || failures || CASE WHEN lease_hash IS NULL THEN '' ELSE ' leased' END
                         || CASE WHEN due_at > clock_timestamp() + '20 seconds'::interval THEN ' later' ELSE '' END,
                       ',' ORDER BY id)
       FROM queue.step WHERE subject_id = '${file}'`,
  );
const jobOf = (): string => server.sql(name, 'SELECT state FROM identity.job');
const codes = (): string[] => lines.map((line) => (JSON.parse(line) as { code: string }).code);
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Uploads a file as the biller does, through the operations. */
async function received(bytes: Buffer, file_name = 'an invented name.pdf'): Promise<string> {
  const call = async (operation: string, input: Row): Promise<Row> => {
    const answer = await dispatch({
      ...{ name: `file.upload.${operation}`, caller: 'session', token: tokenOf('biller') },
      ...{ input: { practice: a1, ...input }, key: randomUUID() },
    });
    assert.ok('output' in answer, JSON.stringify(answer));
    return answer.output as Row;
  };
  const { upload } = await call('begin', { declared_size: bytes.length });
  for (let offset = 0; offset < bytes.length; offset += 8_388_608) {
    const chunk = bytes.subarray(offset, offset + 8_388_608).toString('base64');
    await call('chunk', { upload, offset, bytes: chunk });
  }
  const { received_file: file } = await call('complete', { upload, file_name });
  return String(file);
}

const portsWith = (more: Partial<CheckPorts> = {}): CheckPorts => ({
  ...{ store, keys, logger, sandboxRoot, fileCheckChild, childLimits },
  ...{ scanner: container.client, sandbox: plain, now: () => new Date() },
  ...more,
});
const calm = (): ScannerCounters => ({ sinceCanary: 0, wasDown: false });
const halvesFor = (file: string): TestHalves => halvesOf(server, name, jobs, file);
const check = (
  file: string,
  more: Partial<CheckPorts> = {},
  counters = calm(),
  halves = halvesFor(file),
): Promise<CheckOutcome> => checkFile(portsWith(more), halves, counters);

const theirPdf = (pages = 3, more = ''): Buffer => pdfOf(pages, `${marker} ${more}`);
const theirCsv = (more = ''): Buffer => Buffer.from(`${marker},b\nc,d${more}\n`);
/** The clear bytes of the object of a row. */
async function opened(object: unknown): Promise<Buffer> {
  const row = rowsOf('stored_object').find(({ id }) => id === object);
  assert.ok(row);
  const read = await unsealed(
    { store, keys },
    {
      ...{ firm: String(row.firm_id), practice: row.practice_id as string | null },
      ...{ objectToken: String(row.object_token), keyReference: String(row.key_reference) },
      contentHash: Buffer.from(String(row.content_hash).slice(2), 'hex'),
    },
    { user: people.lead.account },
  );
  const pieces: Uint8Array[] = [];
  for await (const piece of read()) pieces.push(piece);
  return Buffer.concat(pieces);
}
/** Whatever a check left behind of a file that it did not seal. */
const nothingSealed = async (left: 'the file' | 'nothing'): Promise<void> => {
  assert.deepEqual(rowsOf('part'), []);
  assert.equal((await store.list()).length, left === 'the file' ? 1 : 0);
  assert.equal(keys.held.length, left === 'the file' ? 1 : 0);
  assert.equal(rowsOf('stored_object').length, 1);
};
/** The scanner, whose answers a test gives in turn; after the last it calls all clean. */
const scannerSaying = (...answers: ScanAnswer[]): Scanner => ({
  ping: () => Promise.resolve({ ok: true, version: '1.4.7' }),
  canary: () => Promise.resolve({ ok: true }),
  signatureAge: () => Promise.resolve({ ok: true, ageSeconds: 60 }),
  scan: async (bytes) => {
    for await (const piece of bytes instanceof Uint8Array ? [bytes] : bytes) assert.ok(piece);
    return answers.shift() ?? { outcome: 'clean' };
  },
});

test("stages: a PDF gives one part of the upload's practice, a ZIP of three entries three, each with its own sealed object and key [FR-P4-050]", async () => {
  const bytes = theirPdf();
  const file = await received(bytes);
  const halves = halvesFor(file);
  assert.deepEqual(await check(file, {}, calm(), halves), { outcome: 'sealed', parts: 1 });
  // Before the scan, before the child and before the part is sealed.
  assert.equal(halves.extensions, 3);
  assert.deepEqual(stageOf(file), ['sealed', 0, null, 'pdf']);
  const [part, ...others] = rowsOf('part');
  assert.ok(part);
  assert.deepEqual(others, []);
  const [live] = rowsOf('received_file_live_key');
  assert.deepEqual(
    [part.practice_id, part.received_file_id, part.number, part.page_count, part.file_name],
    [a1, file, 1, 3, 'an invented name.pdf'],
  );
  assert.deepEqual(part.byte_ranges, { method: 'stored', ranges: [[0, bytes.length]] });
  assert.equal(part.content_hash, `\\x${sha256(bytes)}`);
  assert.equal(part.received_file_hash, live?.content_hash);
  assert.deepEqual(await opened(part.object), bytes);
  assert.notEqual(part.object, rowsOf('received_file')[0]?.object);
  assert.deepEqual(events(), [['file.checked', 'done', file, { kind: 'pdf', parts: 1 }]]);
  assert.equal(server.sql(name, 'SELECT count(*) FROM queue.step'), '0');
  assert.equal(jobOf(), 'done');
  assert.deepEqual(lines, []);

  const three = zipOf(['1', '2', '3'].map((at) => ({ name: `${at}.csv`, data: theirCsv(at) })));
  const archive = await received(three);
  assert.deepEqual(await check(archive), { outcome: 'sealed', parts: 3 });
  const parts = rowsOf('part').filter((row) => row.received_file_id === archive);
  assert.deepEqual(
    parts.map((row) => row.practice_id),
    [a1, a1, a1],
  );
  assert.equal(new Set(parts.map((row) => row.object)).size, 3);
  assert.equal(new Set(rowsOf('stored_object').map((row) => row.key_reference)).size, 6);
});

test('stages: a part rebuilt from its byte ranges and method equals its stored bytes, and it carries its own hash and the keyed hash of its file [FR-P4-051]', async () => {
  const entries: Packed[] = [
    { name: 'letters/one.pdf', data: theirPdf(2), deflate: true },
    { name: 'two.png', data: pngOf(3, 4) },
    { name: 'three.csv', data: theirCsv(), deflate: true },
  ];
  const archive = zipOf(entries);
  const file = await received(archive, 'invented.zip');
  keys.requests.length = 0;
  assert.deepEqual(await check(file), { outcome: 'sealed', parts: 3 });
  assert.deepEqual(stageOf(file), ['sealed', 0, null, 'zip']);
  const parts = rowsOf('part', 'number');
  const [live] = rowsOf('received_file_live_key');
  assert.deepEqual(
    parts.map(({ number, file_name }) => [number, file_name]),
    entries.map((entry, at) => [at + 1, entry.name]),
  );
  for (const [at, part] of parts.entries()) {
    const { method, ranges } = part.byte_ranges as { method: string; ranges: [number, number][] };
    const packed = Buffer.concat(ranges.map(([start, end]) => archive.subarray(start, end)));
    const { data, deflate = false } = entries[at] ?? assert.fail();
    assert.equal(method, deflate ? 'deflate' : 'stored');
    assert.deepEqual(deflate ? inflateRawSync(packed) : packed, data);
    assert.equal(part.content_hash, `\\x${sha256(data)}`);
    assert.equal(part.received_file_hash, live?.content_hash);
    assert.deepEqual(await opened(part.object), data);
  }
  const made = keys.requests.filter(({ asked }) => asked === 'new').map(({ named }) => named);
  assert.deepEqual(
    made.map(({ firm, practice }) => [firm, practice]),
    Array(3).fill([firmA, a1]),
  );
  const references = rowsOf('stored_object').map((row) => row.key_reference);
  assert.equal(new Set(references).size, 4);
  assert.deepEqual(events(), [['file.checked', 'done', file, { kind: 'zip', parts: 3 }]]);
});

test('stages: a ZIP of 50 entries gives 50 parts [FR-P4-050, SR-P4-009]', async () => {
  const entries = Array.from({ length: 50 }, (_, at) => ({
    ...{ name: `${String(at + 1)}.csv`, data: theirCsv(String(at)), deflate: at % 2 === 0 },
  }));
  const file = await received(zipOf(entries));
  assert.deepEqual(await check(file), { outcome: 'sealed', parts: 50 });
  assert.equal(new Set(rowsOf('part').map(({ content_hash }) => content_hash)).size, 50);
});

test('stages: a file that holds the test signature is refused and no part, no page and no clear copy of it exists afterwards [FR-P4-004]', async () => {
  const bytes = theirPdf(1, words);
  const file = await received(bytes);
  const [live] = rowsOf('received_file_live_key');
  const runs: string[] = [];
  const sandbox: Sandbox = {
    run: (...given) => {
      runs.push('child');
      return plain.run(...given);
    },
  };
  assert.deepEqual(await check(file, { sandbox }), { outcome: 'refused', reason: 'failed_scan' });
  // No program of ours has read it.
  assert.deepEqual(runs, []);
  await nothingSealed('nothing');
  assert.deepEqual([rowsOf('received_file'), rowsOf('received_file_live_key')], [[], []]);
  const [record, ...others] = rowsOf('refused_file_record');
  assert.deepEqual(others, []);
  assert.deepEqual(
    [record?.reason, record?.content_hash, record?.size, record?.account_id],
    ['failed_scan', live?.content_hash, bytes.length, people.biller.account],
  );
  assert.deepEqual(events(), [
    [
      ...['file.refused', 'done', file],
      { reason: 'failed_scan', size: bytes.length, cause: testSignature.name },
    ],
  ]);
  assert.equal(keys.released.length, 1);
  assert.equal(jobOf(), 'done');
  // The same bytes can be received again.
  assert.notEqual(await received(bytes), file);
});

test('stages: a ZIP whose third entry holds the signature is refused whole and the first two entries are not kept [SR-P4-009]', async () => {
  const packed = [theirCsv('1'), theirCsv('2'), theirCsv(words)];
  const archive = zipOf(packed.map((data, at) => ({ name: `${String(at)}.csv`, data })));
  const file = await received(archive);
  // The scanner finds it in the archive too. So that the entry is what is found here, its first
  // answer is not asked for.
  let scans = 0;
  const scanner: Scanner = {
    ...container.client,
    scan: async (bytes, size) => {
      scans += 1;
      return scans === 1 ? scannerSaying().scan(bytes, size) : container.client.scan(bytes, size);
    },
  };
  assert.deepEqual(await check(file, { scanner }), { outcome: 'refused', reason: 'failed_scan' });
  assert.equal(scans, 4);
  await nothingSealed('nothing');
  assert.deepEqual(rowsOf('received_file'), []);
  assert.deepEqual(events(), [
    [
      ...['file.refused', 'done', file],
      { reason: 'failed_scan', size: archive.length, cause: testSignature.name },
    ],
  ]);
});

test('stages: the clear bytes exist only under the sandbox root during the check and nowhere after [SR-P4-006]', async () => {
  const archive = zipOf([
    { name: 'a.csv', data: theirCsv(), deflate: true },
    { name: 'b.csv', data: theirCsv('2') },
  ]);
  const file = await received(archive);
  const seen: [string, number][] = [];
  let step = '';
  const copies = (): number => {
    const found = clearCopies(folder).split('\n').filter(Boolean);
    assert.ok(
      found.every((path) => path.startsWith(`${sandboxRoot}/`)),
      found.join(),
    );
    return found.length;
  };
  const scanner: Scanner = {
    ...container.client,
    scan: (bytes, size) => {
      seen.push(['scan', copies()]);
      return container.client.scan(bytes, size);
    },
  };
  const sandbox: Sandbox = {
    run: (child, run, read) => {
      seen.push(['child', copies()]);
      step = join(run.input.path, '..');
      assert.equal(statSync(step).mode & 0o777, 0o700);
      assert.equal(statSync(run.input.path).mode & 0o777, 0o600);
      return plain.run(child, run, read);
    },
  };
  assert.deepEqual(await check(file, { scanner, sandbox }), { outcome: 'sealed', parts: 2 });
  // The archive holds one entry as it is, and is one copy; its entries are two more.
  assert.deepEqual(seen, [
    ['scan', 0],
    ['child', 1],
    ['scan', 3],
    ['scan', 3],
  ]);
  assert.match(step, new RegExp(`^${sandboxRoot}/[0-9a-f-]{36}$`));
});

test('stages: what a runner that died left of a step is removed before the step runs again [SR-P4-006]', async () => {
  const file = await received(theirCsv());
  const halves = halvesFor(file);
  const scanner: Scanner = {
    ...container.client,
    ping: () => {
      mkdirSync(join(sandboxRoot, begun, 'entries'), { recursive: true });
      writeFileSync(join(sandboxRoot, begun, 'file'), `${marker} of before`);
      writeFileSync(join(sandboxRoot, begun, 'entries/0001'), `${marker} of before`);
      return container.client.ping();
    },
  };
  let begun = '';
  const watched: TestHalves = {
    ...halves,
    begin: (work) =>
      halves.begin((tx) => {
        begun = tx.principal.stepId;
        return work(tx);
      }),
  };
  assert.deepEqual(await check(file, { scanner }, calm(), watched), {
    outcome: 'sealed',
    parts: 1,
  });
});

test('stages: a file that the child refuses is refused with the reason of the record and the word of the child [FR-P4-002, FR-P4-003, FR-P4-035]', async () => {
  // The real child, on a file that is of no kind.
  const bytes = Buffer.from(`\u0000\u0001 ${marker}`);
  const none = await received(bytes);
  assert.deepEqual(await check(none), { outcome: 'refused', reason: 'not_a_kind' });
  assert.deepEqual(events(), [
    [
      ...['file.refused', 'done', none],
      { reason: 'not_a_kind', size: bytes.length, cause: 'not_a_kind' },
    ],
  ]);
  await nothingSealed('nothing');

  const overs: Partial<Record<RefusalReason, string>> = {
    over_file_size: 'file',
    over_pages: 'pages',
    over_megapixels: 'megapixels',
    over_archive_entries: 'archiveEntries',
    over_archive_expanded: 'archiveExpanded',
    over_archive_ratio: 'archiveRatio',
    over_xlsx_expanded: 'xlsxExpanded',
    over_xlsx_ratio: 'xlsxRatio',
  };
  for (const [at, word] of refusals.entries()) {
    const file = await received(theirCsv(String(at)));
    const limit = overs[word];
    const said = { version: 1, outcome: 'refused', reason: word, ...(limit && { limit }) };
    const fileCheckChild = childOf(`answer(${JSON.stringify(said)})`);
    let reason = 'not_a_kind';
    if (limit) reason = 'over_limit';
    else if (word === 'kind_not_yet_accepted') reason = word;
    assert.deepEqual(
      await check(file, { fileCheckChild, scanner: scannerSaying() }),
      { outcome: 'refused', reason },
      word,
    );
    const [, , , detail] = events().at(-1) as [string, string, string, Row];
    assert.deepEqual([detail.reason, detail.cause], [reason, limit ?? word]);
    assert.deepEqual(stageOf(file), []);
  }
});

test('stages: an answer that lists 1,001 entries is refused over the limit, and nothing is scanned after the file itself [FR-P4-003, LD-F-58]', async () => {
  const file = await received(theirCsv());
  const entry = { name: 'a.csv', size: 1, kind: 'csv', method: 'stored', start: 0, packedSize: 1 };
  const listing = (count: number): Child =>
    childOf(
      `mkdirSync(output + '/entries');
       const entries = Array.from({ length: ${String(count)} }, (_, at) => ({ number: at + 1, ...${JSON.stringify(entry)} }));
       for (const { number } of entries) writeFileSync(output + '/entries/' + String(number).padStart(4, '0'), 'x');
       answer({ ...accepted, kind: 'zip', entries });`,
    );
  let scans = 0;
  const base = scannerSaying();
  const scanner: Scanner = { ...base, scan: (...given) => ((scans += 1), base.scan(...given)) };
  const made = keys.requests.length;
  assert.deepEqual(await check(file, { scanner, fileCheckChild: listing(1_001) }), {
    ...{ outcome: 'refused', reason: 'over_limit' },
  });
  assert.equal(scans, 1);
  assert.deepEqual(
    keys.requests.slice(made).map(({ asked }) => asked),
    ['open'],
  );
  const [, , , detail] = events()[0] as [string, string, string, Row];
  assert.equal(detail.cause, 'archiveEntries');
  await nothingSealed('nothing');
  assert.equal(limits.archiveEntries, 1_000);
});

test('stages: with the scanner stopped the file is waiting with its reason and the step retries uncounted; with signatures 73 hours old the same [ST-P4-002]', async () => {
  const file = await received(theirPdf());
  const counters = calm();
  container.stop();
  try {
    assert.deepEqual(await check(file, {}, counters), {
      ...{ outcome: 'waiting', reason: 'scanner_down' },
    });
  } finally {
    await container.start();
  }
  assert.deepEqual(stageOf(file), ['waiting', 0, 'scanner_down', null]);
  assert.equal(stepsOf(file), 'ready 0 later');
  assert.deepEqual(codes(), ['scanner.unavailable']);
  assert.ok(counters.wasDown);

  container.age(73 * 3600);
  assert.deepEqual(await check(file, {}, counters), {
    ...{ outcome: 'waiting', reason: 'signatures_old' },
  });
  assert.deepEqual(stageOf(file), ['waiting', 0, 'signatures_old', null]);
  assert.equal(stepsOf(file), 'ready 0 later');
  // To the hour.
  container.age(71 * 3600);
  assert.deepEqual(await check(file, {}, counters), { outcome: 'sealed', parts: 1 });
  assert.deepEqual(counters, { sinceCanary: 1, wasDown: false });
  container.age(60);
  assert.deepEqual(
    events().map((event) => (event as unknown[])[3]),
    [{ reason: 'scanner_down' }, { reason: 'signatures_old' }, { kind: 'pdf', parts: 1 }],
  );
});

test('stages: signatures that are dated after now leave the file waiting, and the log names the clock [ST-P4-002]', async () => {
  const file = await received(theirCsv());
  const now = (): Date => new Date(Date.now() - 3_600_000);
  assert.deepEqual(await check(file, { now }), { outcome: 'waiting', reason: 'scanner_down' });
  assert.deepEqual(codes(), ['scanner.clock']);
  assert.deepEqual(stageOf(file), ['waiting', 0, 'scanner_down', null]);
  assert.equal(stepsOf(file), 'ready 0 later');

  const scanner: Scanner = {
    ...container.client,
    signatureAge: () => Promise.resolve({ ok: false, reason: 'no_database' }),
  };
  assert.deepEqual(await check(file, { scanner }), { outcome: 'waiting', reason: 'scanner_down' });
  assert.deepEqual(codes(), ['scanner.clock', 'scanner.unavailable']);
  await nothingSealed('the file');
});

test('stages: after 100 files, and after a scanner that was down, the canary is sent first, and a captured scanner scans nothing [ADR-042]', async () => {
  const file = await received(theirCsv());
  let scans = 0;
  const watched: Scanner = {
    ...container.client,
    scan: (...given) => ((scans += 1), container.client.scan(...given)),
  };
  container.stop();
  await container.start('another');
  try {
    for (const counters of [
      { sinceCanary: 100, wasDown: false },
      { sinceCanary: 0, wasDown: true },
    ]) {
      lines.length = 0;
      assert.deepEqual(await check(file, { scanner: watched }, counters), {
        ...{ outcome: 'waiting', reason: 'scanner_down' },
      });
      assert.deepEqual(codes(), ['scanner.captured']);
      assert.ok(counters.wasDown);
    }
    assert.equal(scans, 0);
    assert.deepEqual(stageOf(file), ['waiting', 0, 'scanner_down', null]);
  } finally {
    container.stop();
    await container.start();
  }
  const counters = { sinceCanary: 100, wasDown: true };
  assert.equal((await check(file, {}, counters)).outcome, 'sealed');
  assert.deepEqual(counters, { sinceCanary: 1, wasDown: false });
  // Not before its turn.
  const next = await received(theirCsv('2'));
  let canaries = 0;
  const counted: Scanner = {
    ...scannerSaying(),
    canary: () => ((canaries += 1), Promise.resolve({ ok: true })),
  };
  await check(next, { scanner: counted }, { sinceCanary: 99, wasDown: false });
  assert.equal(canaries, 0);
});

test('stages: what the scanner does not call clean is refused with its word, or waits, and is never sealed [FR-P4-035, SR-P4-007]', async () => {
  const reasons = [
    ...(['over_limit', 'encrypted', 'heuristic', 'scanner_error', 'answer_unknown'] as const),
    ...(['answer_too_long', 'cut_off', 'timed_out'] as const),
  ];
  const long = `Invented.${'n'.repeat(111)}`;
  const cases: [ScanAnswer, string, string][] = [
    ...reasons.map((reason): [ScanAnswer, string, string] => [
      { outcome: 'refused', reason },
      ...(['scan_partial', reason] as const),
    ]),
    [{ outcome: 'found', name: 'Invented.Name-1' }, 'failed_scan', 'Invented.Name-1'],
    // The longest name of a signature is longer than a word of an event may be.
    [{ outcome: 'found', name: long }, 'failed_scan', long.slice(0, 64)],
  ];
  for (const [at, [answer, reason, cause]] of cases.entries()) {
    const file = await received(theirCsv(String(at)));
    assert.deepEqual(await check(file, { scanner: scannerSaying(answer) }), {
      ...{ outcome: 'refused', reason },
    });
    const [, , , detail] = events().at(-1) as [string, string, string, Row];
    assert.deepEqual([detail.reason, detail.cause], [reason, cause]);
    assert.deepEqual(stageOf(file), []);
    assert.deepEqual(await store.list(), []);
  }
  for (const reason of ['no_socket', 'connect_failed', 'not_answering'] as const) {
    const file = await received(theirCsv(reason));
    const counters = calm();
    const scanner = scannerSaying({ outcome: 'unavailable', reason });
    assert.deepEqual(await check(file, { scanner }, counters), {
      ...{ outcome: 'waiting', reason: 'scanner_down' },
    });
    assert.ok(counters.wasDown);
    assert.deepEqual(stageOf(file), ['waiting', 0, 'scanner_down', null]);
  }
  assert.deepEqual(rowsOf('part'), []);
});

test('stages: a child killed half-way leaves no part; three failures leave the file failed and the step failed [ST-P4-010]', async () => {
  const file = await received(theirPdf());
  const crashes = childOf('process.exit(1)');
  const attempts: unknown[] = [];
  for (const isLast of [false, false, true]) {
    assert.deepEqual(await check(file, { fileCheckChild: crashes }), { outcome: 'failed', isLast });
    attempts.push(...stageOf(file).slice(0, 3));
    await nothingSealed('the file');
    if (!isLast) assert.match(stepsOf(file), /^ready [12] later$/);
  }
  assert.deepEqual(attempts, [
    ...['failed', 1, 'worker_failed'],
    ...['failed', 2, 'worker_failed'],
    ...['failed', 3, 'worker_failed'],
  ]);
  assert.equal(jobOf(), 'failed');
  const event = (outcome: string, attempt: number) => [
    ...['file.check_failed', outcome, file],
    { reason: 'worker_failed', attempt },
  ];
  assert.deepEqual(events(), [
    event('done', 1),
    event('done', 2),
    event('done', 3),
    event('failed', 3),
  ]);
  assert.deepEqual(codes(), Array(3).fill('file.check.failed'));

  // One that is killed at its time, with an entry written and no answer.
  const other = await received(theirCsv());
  const sleeps = childOf(
    `mkdirSync(output + '/entries');
     writeFileSync(output + '/entries/0001', readFileSync(input + '/file'));
     setInterval(() => undefined, 1000);`,
  );
  const short = { fileCheckChild: sleeps, childLimits: { ...childLimits, seconds: 1 } };
  assert.deepEqual(await check(other, short), { outcome: 'failed', isLast: false });
  assert.equal((JSON.parse(lines.at(-1) ?? '') as Row).reason, 'timed_out');
  assert.deepEqual(stageOf(other).slice(0, 3), ['failed', 1, 'worker_failed']);
  assert.deepEqual(rowsOf('part'), []);
  // Another try goes well.
  assert.deepEqual(await check(other), { outcome: 'sealed', parts: 1 });
});

test('stages: clear bytes that are no longer those that were received are a failure, and are not sealed [SR-P4-006, SR-P4-007]', async () => {
  const bytes = theirCsv();
  const file = await received(bytes);
  // One that lets its child change the file it reads.
  const sandbox: Sandbox = {
    run: async (child, run, read) => {
      const answer = await plain.run(child, run, read);
      writeFileSync(run.input.path, Buffer.from(bytes).reverse());
      return answer;
    },
  };
  assert.deepEqual(await check(file, { sandbox }), { outcome: 'failed', isLast: false });
  assert.deepEqual(codes(), ['file.check.object_unreadable']);
  await nothingSealed('the file');
});

test('stages: a file whose check failed three times is for a person, and its step fails [ST-P4-010]', async () => {
  const file = await received(theirCsv());
  server.sql(
    name,
    `UPDATE files.received_file SET state = 'failed', failed_attempts = 3, reason = 'worker_failed'`,
  );
  assert.deepEqual(await check(file), { outcome: 'needs_person' });
  assert.equal(jobOf(), 'failed');
  assert.deepEqual(events(), [['file.check_failed', 'failed', file, null]]);
  assert.deepEqual(stageOf(file).slice(0, 2), ['failed', 3]);
});

test('stages: a file that is handled otherwise ends its step and changes nothing [ST-P4-024]', async () => {
  const file = await received(theirCsv());
  server.sql(name, `UPDATE files.received_file SET state = 'being_erased'`);
  assert.deepEqual(await check(file), { outcome: 'not_now' });
  assert.deepEqual(stageOf(file).slice(0, 1), ['being_erased']);
  assert.deepEqual([events(), jobOf()], [[], 'done']);
});

test('stages: an answer that tells of an entry that cannot be is a failure of the child, counted [SR-P4-007, LD-F-58]', async () => {
  const good = { number: 1, name: 'a.csv', size: 4, kind: 'csv', method: 'stored', start: 0 };
  const entry = { ...good, packedSize: 4 };
  const write = `mkdirSync(output + '/entries'); writeFileSync(output + '/entries/0001', 'a,b\\n');`;
  const bytes = theirCsv();
  const cases: [what: string, text: string][] = [
    ['no file', `answer({ ...accepted, kind: 'zip', entries: [${JSON.stringify(entry)}] })`],
    ...(
      [
        ['a packed file of another size', { ...entry, packedSize: 3 }],
        ['a file of another size', { ...entry, size: 5, packedSize: 5 }],
      ] as [string, Row][]
    ).map(([what, one]): [string, string] => [
      what,
      `${write} answer({ ...accepted, kind: 'zip', entries: [${JSON.stringify(one)}] })`,
    ]),
    [
      'a range past the end',
      `${write} answer({ ...accepted, kind: 'zip', entries: [{ ...${JSON.stringify(entry)}, start: size - 3 }] })`,
    ],
    [
      // To the received file, once it is among the entries, and as long as it states.
      'a link',
      `mkdirSync(output + '/entries'); symlinkSync('../file', output + '/entries/0001');
       const own = lstatSync(output + '/entries/0001').size;
       answer({ ...accepted, kind: 'zip', entries: [{ ...${JSON.stringify(entry)}, size: own, packedSize: own }] })`,
    ],
    ['another size of the file', `answer({ ...accepted, kind: 'csv', size: size + 1 })`],
    ['no answer', ''],
    ['words that are none', `writeFileSync(output + '/answer.json', '{"version": 1')`],
  ];
  for (const [at, [what, text]] of cases.entries()) {
    const file = await received(theirCsv(String(at)));
    const ports = { fileCheckChild: childOf(text), scanner: scannerSaying() };
    assert.deepEqual(await check(file, ports), { outcome: 'failed', isLast: false }, what);
    assert.deepEqual(stageOf(file).slice(0, 3), ['failed', 1, 'worker_failed'], what);
    assert.equal(stepsOf(file), 'ready 1 later', what);
  }
  assert.deepEqual(rowsOf('part'), []);
  // And the range that ends with the file is right.
  const file = await received(bytes);
  const last = { ...entry, start: bytes.length - 4 };
  const fileCheckChild = childOf(
    `${write} answer({ ...accepted, kind: 'zip', entries: [${JSON.stringify(last)}] })`,
  );
  const answer = await check(file, { fileCheckChild, scanner: scannerSaying() });
  assert.deepEqual(answer, { outcome: 'sealed', parts: 1 });
});

test('stages: a scanner that refuses, a child that crashes, a sandbox that times out and a key service that is down each leave the file unreadable: failed or waiting, never sealed [SR-P4-007]', async () => {
  const archive = zipOf([
    { name: 'a.csv', data: theirCsv('1') },
    { name: 'b.csv', data: theirCsv('2') },
  ]);
  const file = await received(archive);
  keys.refusal = 'unavailable';
  assert.deepEqual(await check(file), { outcome: 'again' });
  keys.refusal = null;
  // Nothing is said of the file, and the step comes again without a count.
  assert.deepEqual(stageOf(file), ['checking', 0, null, null]);
  assert.equal(stepsOf(file), 'ready 0 later');
  assert.deepEqual([codes(), events()], [['file.check.keys_unavailable'], []]);
  await nothingSealed('the file');

  // The key of the second part.
  let asked = 0;
  const failing = {
    ...keys,
    newKey: (named: Parameters<MemoryKeys['newKey']>[0]) => {
      asked += 1;
      return asked === 2
        ? Promise.resolve({ ok: false, reason: 'unavailable' } as const)
        : keys.newKey(named);
    },
  };
  assert.deepEqual(await check(file, { keys: failing }), { outcome: 'again' });
  assert.equal(asked, 2);
  assert.deepEqual(stageOf(file), ['checking', 0, null, null]);
  await nothingSealed('the file');
  assert.equal(keys.released.length, 1);

  // It is begun again from there.
  assert.deepEqual(await check(file), { outcome: 'sealed', parts: 2 });
});

test('stages: a store that fails is no fault of the file: it is not refused, and the step comes again [SR-P4-007]', async () => {
  const file = await received(theirCsv());
  const breaking = (more: Partial<ObjectStore>): ObjectStore => ({ ...store, ...more });
  const failsAfter = async function* (location: string) {
    yield* store.get(location);
    throw new ObjectStoreError('io');
  };
  const io = (): Promise<never> => Promise.reject(new ObjectStoreError('io'));
  // The scanner is told of a file that is cut off. What it says of that is not believed.
  assert.deepEqual(await check(file, { store: breaking({ get: failsAfter }) }), {
    outcome: 'again',
  });
  assert.deepEqual(await check(file, { store: breaking({ put: io }) }), { outcome: 'again' });
  assert.deepEqual(codes(), Array(2).fill('file.check.storage_unavailable'));
  assert.deepEqual(stageOf(file), ['checking', 0, null, null]);
  assert.equal(stepsOf(file), 'ready 0 later');

  // One that is withheld is not opened, and that is a failure that is counted.
  server.sql(name, `UPDATE files.stored_object SET state = 'withheld'`);
  keys.requests.length = 0;
  assert.deepEqual(await check(file), { outcome: 'failed', isLast: false });
  assert.deepEqual(keys.requests, []);
  server.sql(name, `UPDATE files.stored_object SET state = 'stored'`);
  // As are bytes that are not the ones that were stored, and none.
  const [path = ''] = await store.list();
  const whole = readFileSync(join(storeRoot, path));
  writeFileSync(join(storeRoot, path), Buffer.concat([whole.subarray(0, -1), Buffer.of(1)]));
  assert.deepEqual(await check(file), { outcome: 'failed', isLast: false });
  await store.delete(path);
  assert.deepEqual(await check(file), { outcome: 'failed', isLast: true });
  assert.deepEqual(codes().slice(2), Array(3).fill('file.check.object_unreadable'));
  assert.deepEqual(stageOf(file), ['failed', 3, 'worker_failed', null]);
  assert.deepEqual(rowsOf('part'), []);
});

test("stages: the halves run under the step's scope, the outside work under none, and a lease that ended between them stores nothing [LD-F-19]", async () => {
  const file = await received(theirCsv());
  const open = (): string =>
    server.sql(
      name,
      `SELECT count(*) FROM pg_stat_activity WHERE usename = '${jobLogin}' AND state <> 'idle'`,
    );
  const seen: string[] = [];
  const ending = (when: 'sealed' | 'scanned'): Partial<CheckPorts> => ({
    store: {
      ...store,
      put: async (...given) => {
        seen.push(open());
        const answer = await store.put(...given);
        if (when === 'sealed') halves.endLease();
        return answer;
      },
    },
    scanner: {
      ...container.client,
      scan: async (...given) => {
        seen.push(open());
        const answer = await container.client.scan(...given);
        if (when === 'scanned') halves.endLease();
        return answer;
      },
    },
  });
  let halves = halvesFor(file);
  const gone = { outcome: 'not_stored', because: 'gone' };
  assert.deepEqual(await check(file, ending('sealed'), calm(), halves), gone);
  assert.deepEqual(seen, ['0', '0']);
  assert.deepEqual(stageOf(file), ['checking', 0, null, null]);
  assert.deepEqual(events(), []);
  await nothingSealed('the file');

  halves = halvesFor(file);
  assert.deepEqual(await check(file, ending('scanned'), calm(), halves), gone);
  assert.deepEqual(seen, ['0', '0', '0']);
  await nothingSealed('the file');

  // Another takes the file, which is under a check still.
  assert.deepEqual(await check(file), { outcome: 'sealed', parts: 1 });
  // And what does not open is not checked.
  assert.deepEqual(await check(file, {}, calm(), halves), {
    ...{ outcome: 'not_opened', because: 'gone' },
  });
});

test('stages: a step whose principal changed while it opened is asked for once more, and twice is an answer [LD-F-19]', async () => {
  const changing = (halves: TestHalves, times: number): TestHalves => {
    let [begins, stores] = [0, 0];
    return {
      ...halves,
      begin: (work) =>
        (begins += 1) <= times ? Promise.resolve({ answer: 'changed' }) : halves.begin(work),
      store: (...given) =>
        (stores += 1) <= times ? Promise.resolve({ answer: 'changed' }) : halves.store(...given),
    };
  };
  const file = await received(theirCsv());
  const no = await check(file, {}, calm(), changing(halvesFor(file), 2));
  assert.deepEqual(no, { outcome: 'not_opened', because: 'changed' });
  assert.deepEqual(stageOf(file), ['received', 0, null, null]);
  const halves = halvesFor(file);
  const stuck = { ...changing(halves, 2), begin: halves.begin };
  const answer = await check(file, {}, calm(), stuck);
  assert.deepEqual(answer, { outcome: 'not_stored', because: 'changed' });
  await nothingSealed('the file');
  const yes = await check(file, {}, calm(), changing(halvesFor(file), 1));
  assert.deepEqual(yes, { outcome: 'sealed', parts: 1 });
});

test('stages: when nobody knows whether the seal was kept, the objects of the parts stay [FR-P4-050]', async () => {
  const file = await received(theirCsv());
  const halves = halvesFor(file);
  const lost: TestHalves = {
    ...halves,
    store: async (...given) => {
      await halves.store(...given);
      throw new DatabaseError('gone');
    },
  };
  assert.deepEqual(await check(file, {}, calm(), lost), { outcome: 'crashed' });
  assert.deepEqual(codes(), ['file.check.crashed']);
  const [part] = rowsOf('part');
  assert.deepEqual(await opened(part?.object), theirCsv());
  assert.deepEqual(keys.released, []);
});

test('stages: work that goes wrong is a crash: the log has its code, and nothing is kept of it [SR-P4-007]', async () => {
  const file = await received(theirCsv());
  const crashing = (ports: Partial<CheckPorts>) => check(file, ports);
  assert.deepEqual(
    await crashing({ sandbox: { run: () => Promise.reject(new Error(`of ${marker}`)) } }),
    { outcome: 'crashed' },
  );
  // The objects that were sealed go when their rows cannot be written.
  const halves = halvesFor(file);
  const refusing: TestHalves = { ...halves, store: () => Promise.reject(new Error('invented')) };
  assert.deepEqual(await check(file, {}, calm(), refusing), { outcome: 'crashed' });
  assert.deepEqual(codes(), ['file.check.crashed', 'file.check.crashed']);
  await nothingSealed('the file');
  assert.deepEqual(stageOf(file), ['checking', 0, null, null]);
});

test('stages: an object that cannot be removed after a refusal is told in the log and the refusal stands [FR-P4-035]', async () => {
  const file = await received(theirCsv());
  const release = (): Promise<{ ok: false; reason: 'unavailable' }> =>
    Promise.resolve({ ok: false, reason: 'unavailable' });
  const scanner = scannerSaying({ outcome: 'found', name: 'Invented' });
  assert.deepEqual(await check(file, { scanner, keys: { ...keys, release } }), {
    ...{ outcome: 'refused', reason: 'failed_scan' },
  });
  assert.deepEqual(codes(), ['file.check.object_not_removed']);
  assert.deepEqual([rowsOf('received_file'), await store.list()], [[], []]);
});

test('stages: the file of a firm that is suspended is not begun, and its step comes again [FR-P4-010]', async () => {
  const file = await received(theirCsv());
  server.sql(name, `UPDATE identity.firm SET state = 'suspended_contract' WHERE id = '${firmA}'`);
  try {
    assert.deepEqual(await check(file), { outcome: 'again' });
  } finally {
    server.sql(name, `UPDATE identity.firm SET state = 'active' WHERE id = '${firmA}'`);
  }
  assert.deepEqual(stageOf(file), ['received', 0, null, null]);
  assert.equal(stepsOf(file), 'ready 0 later');
});

test('stages: the job asks for the key of the received file and for one of its own for each part [SR-P4-024]', async () => {
  const file = await received(theirCsv());
  const job = server.sql(name, 'SELECT id FROM identity.job');
  keys.requests.length = 0;
  await check(file);
  const named = (one: KeyName & { actor: unknown; reason: string }) => [
    ...[one.firm, one.practice, one.actor, one.reason],
  ];
  assert.deepEqual(
    keys.requests.map((request) => [request.asked, ...named(request.named)]),
    [
      ['open', firmA, null, { job }, 'read'],
      ['new', firmA, a1, { job }, 'write'],
    ],
  );
  // Every array that was given is overwritten.
  assert.ok(keys.given.every((key) => key.every((byte) => byte === 0)));
});
