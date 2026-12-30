import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { catalogue } from '@rcm/catalogue';
import { openDatabase, type Database } from '@rcm/data';
import { dispatcher, unrecordedTo, type Call, type Dispatcher, type Result } from '@rcm/dispatcher';
import {
  fileActions,
  fileOperations,
  fileService,
  pageCache,
  type PagePorts,
  type UploadPorts,
} from '@rcm/file-service';
import { createLogger } from '@rcm/logger';
import { directoryStore, ObjectStoreError } from '@rcm/object-store';
import { jpeg, pageDrawChild, pdf, png, tiff, type PdfPage } from '@rcm/page-child-test';
import { plainSandbox, type Child } from '@rcm/sandbox';
import { people } from '@rcm/synthetic';
import { startServer, waitFor } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import type { FastifyInstance } from 'fastify';
import { createApp } from './app.ts';
import { checked } from './test-support/checked.ts';
import { openingKeys } from './test-support/downloads.ts';
import {
  pagedDocument,
  pagesFixture,
  readPng,
  type Paged,
  type Size,
} from './test-support/pages.ts';
import { a1, a2, b1, firmA, sampleTokenOf, tokenOf } from './test-support/samples.ts';
import { uploadRows } from './test-support/uploads.ts';

// First, for it throws where its program is not installed: nothing is left behind then.
const drawing = pageDrawChild();
const server = startServer();
let name: string;
let database: Database;
let pooler: Awaited<ReturnType<typeof productPooler>>;
let app: FastifyInstance;
let port: number;
const lines: string[] = [];
const log = createLogger({ service: 'api', build: 'dev' }, (line) => void lines.push(line));
let calls: string[] = [];
/** What a test does before a call is answered, and while a page is drawn. */
let beforeCall: (call: Call) => void = () => undefined;
let whileDrawing: () => void = () => undefined;
let storeFails = false;
let child: Child = drawing;

const folder = mkdtempSync(join(tmpdir(), 'rcm-page-route-'));
const [storeRoot, cacheRoot, sandboxRoot] = ['store', 'cache', 'sandbox'].map((of) =>
  join(folder, of),
) as [string, string, string];
for (const one of ['store', 'cache', 'sandbox', 'quarantine']) mkdirSync(join(folder, one));
const store = directoryStore(storeRoot);
const plain = plainSandbox({ root: sandboxRoot });
const pagePorts: PagePorts = {
  cache: pageCache({ directory: cacheRoot, bytes: 100_000_000 }),
  sandboxRoot,
  child: drawing,
  sandbox: {
    run: (_child, run, read) => {
      // The clear bytes that it draws from are for nobody else.
      assert.equal(statSync(run.input.path).mode & 0o777, 0o600);
      assert.deepEqual(run.limits, {
        ...{ seconds: 10, memoryBytes: 2_147_483_648, outputBytes: 300_000_000 },
        ...{ answerBytes: 131_072, processes: 4 },
      });
      whileDrawing();
      // The plain shape counts every process of the user, the ones outside the run too.
      return plain.run(child, { ...run, limits: { ...run.limits, processes: 4096 } }, read);
    },
  },
};
const keys = openingKeys();
const portsWith = (pages: PagePorts | null): UploadPorts => ({
  ...keys,
  store: {
    ...store,
    // As the real one, which fails when it is read and not when it is asked.
    get: async function* (location) {
      if (storeFails) throw new ObjectStoreError('io');
      yield* store.get(location);
    },
  },
  quarantine: {
    directory: join(folder, 'quarantine'),
    space: () => Promise.resolve({ free: 1e12, size: 1e12 }),
  },
  acceptedHashes: null,
  whereFrom: () => 'us',
  pages,
  logger: log,
});
const ports = portsWith(pagePorts);

const dispatchOf = (of: UploadPorts): Dispatcher['dispatch'] => {
  const registry = catalogue(fileOperations(of), fileActions);
  assert.ok(registry.ok);
  return dispatcher({ registry, database, logger: log }).dispatch;
};
const appWith = (pages: PagePorts | null): FastifyInstance => {
  const dispatch = dispatchOf(portsWith(pages));
  return createApp(log, 'dev', {
    operations: {
      dispatch: (call): Promise<Result> => {
        calls.push(`${call.caller} ${call.name}`);
        beforeCall(call);
        return dispatch(call);
      },
      tokenOf: sampleTokenOf,
    },
    pages,
  });
};

before(async () => {
  name = await productDatabase(server);
  server.sql(name, pagesFixture);
  await bringRows(server, name, uploadRows(ports));
  pooler = await productPooler(server);
  database = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    ...{ tables, connections: 4 },
    onUnrecorded: unrecordedTo(log),
  });
  app = appWith(pagePorts);
  await app.listen({ host: '127.0.0.1', port: 0 });
  ({ port } = app.server.address() as AddressInfo);
});
beforeEach(async () => {
  [calls, lines.length, storeFails, child] = [[], 0, false, drawing];
  [beforeCall, whileDrawing] = [() => undefined, () => undefined];
  await pagePorts.cache.clear();
  server.sql(
    name,
    'DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record; DELETE FROM audit.event',
  );
});
afterEach(() => {
  // Neither a run nor the clear bytes of a document, whatever became of the drawing.
  if (existsSync(sandboxRoot)) assert.deepEqual(readdirSync(sandboxRoot), []);
  for (const secret of [folder, person.familyName, person.memberNumber]) {
    assert.equal(lines.join('').includes(secret), false, 'something was told');
  }
});
after(async () => {
  await app.close();
  await database.end();
  server.stop();
  rmSync(folder, { recursive: true, force: true });
});

interface Answered {
  status: number | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}
const ask = (
  path: string,
  {
    method = 'GET',
    who = 'viewer',
    body,
    more = {},
  }: {
    method?: string;
    who?: string | null;
    body?: unknown;
    more?: Record<string, string>;
  } = {},
): Promise<Answered> =>
  new Promise((resolve, reject) => {
    const headers = {
      ...more,
      ...(who !== null && { 'x-sample-token': tokenOf(who) }),
      ...(body !== undefined && {
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      }),
    };
    const asked = request({ host: '127.0.0.1', port, method, path, headers }, (answer) => {
      const pieces: Buffer[] = [];
      answer.on('data', (piece: Buffer) => pieces.push(piece));
      answer.on('error', reject);
      answer.on('end', () => {
        const { statusCode: status, headers: given } = answer;
        resolve({ status, headers: given, body: Buffer.concat(pieces) });
      });
    });
    asked.on('error', reject);
    asked.end(body === undefined ? undefined : JSON.stringify(body));
  });
const [person] = people(35, 1) as [ReturnType<typeof people>[number]];
const by = {
  get database() {
    return database;
  },
  sql: (text: string): string => server.sql(name, text),
  ports,
};
const put = (
  bytes: Uint8Array,
  sizes: readonly Size[],
  more: { kind?: string | null; received?: string; givenName?: string } = {},
): Promise<Paged> => pagedDocument(by, bytes, sizes, more);
const pathOf = (page: string | undefined, practice: string = a1): string =>
  `/api/page/${practice}/${page ?? ''}`;
const said = ({ status, body }: Answered): unknown[] => [
  status,
  (JSON.parse(body.toString()) as { answer: string }).answer,
];
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const events = (): { action: string; outcome: string; record: string; detail: unknown }[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(json_build_object('action', e.action, 'outcome', e.outcome,
                'record', r.subject_id, 'detail', e.detail) ORDER BY e.id), '[]')
         FROM audit.event e LEFT JOIN audit.identity_record r
           ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier`,
    ),
  ) as never;
const actions = (): string[] => events().map(({ action, outcome }) => `${action} ${outcome}`);
const details = (): unknown[] => events().map(({ detail }) => detail);
/** The codes of the log but those of a request and of a refusal, each with its reason. */
const told = (): string[] =>
  lines
    .map((line) => JSON.parse(line) as { code: string; reason?: string })
    .filter(({ code }) => code.startsWith('page.'))
    .map(({ code, reason }) => (reason === undefined ? code : `${code} ${reason}`));
const inCache = (): string[] =>
  readdirSync(cacheRoot, { recursive: true, withFileTypes: true })
    .filter((one) => one.isFile())
    .map((one) => join(one.parentPath, one.name));

/** A hundred points of the picture are 36 of the PDF: what lies between such lines is sharp. */
const letterBox = '0 0 612 792';
const [black, white] = ['0 0 0', '255 255 255'];
const letter: Size = [1700, 2200];
/** A square of 100 points at 100 from the left and 100 from the foot. */
const square = '36 36 36 36 re f';
const page = (content: string): PdfPage => ({ box: letterBox, content });
const blackSquare = pdf({ pages: [page(`0 g ${square}`)] });
/** Each time another file: a firm has the same bytes once. What stands behind its end is no page. */
const oneBlack = (): Buffer => Buffer.concat([blackSquare, Buffer.from(`\n%${randomUUID()}\n`)]);
/** Points of the first picture: in the square, and outside. */
const inSquare = [150, 2050] as const;
const mask = (
  of: string | undefined,
  state: 'proposed' | 'in_force',
  area: Record<string, number> | null,
  replaces?: string,
): string =>
  `INSERT INTO files.page_mask (firm_id, practice_id, page_id, whole_page, area, reason, proposed_by_code, marked_by, replaces_id, state)
   VALUES ('${firmA}', '${a1}', '${of ?? ''}', ${String(area === null)}, ${area === null ? 'NULL' : `'${JSON.stringify(area)}'`},
           'cheque', false, (SELECT id FROM identity.account WHERE firm_id = '${firmA}' LIMIT 1), ${replaces === undefined ? 'NULL' : `'${replaces}'`}, '${state}');
   UPDATE files.page SET mask_state = '${state}', version = version + 1 WHERE id = '${of ?? ''}';`;
const pageRow = (of: string | undefined): Record<string, unknown> =>
  JSON.parse(
    server.sql(
      name,
      `SELECT json_build_object('image', masked_image, 'hash', encode(image_hash, 'hex'), 'version', version)
         FROM files.page WHERE id = '${of ?? ''}'`,
    ),
  ) as never;
const objectsOf = (of: string | undefined): string[] =>
  server
    .sql(
      name,
      `SELECT state FROM files.stored_object WHERE owner_type = 'page' AND owner_id = '${of ?? ''}'`,
    )
    .split('\n')
    .filter(Boolean);

test('page: the served bytes are a PNG our decoder reads, of the size of the row: one bit for a page of two tones, eight for one of greys, three times eight for one in colour [FR-P4-082, FR-P4-021]', async () => {
  const bytes = pdf({
    pages: [page(`0 g ${square}`), page(`.5 g ${square}`), page(`1 0 0 rg ${square}`)],
  });
  const { pages } = await put(bytes, [letter, letter, letter]);
  const seen = [];
  for (const one of pages) {
    const { status, headers, body } = await ask(pathOf(one));
    assert.equal(status, 200, body.toString('latin1', 0, 200));
    assert.equal(headers['content-length'], String(body.length));
    const { at, ...form } = readPng(body);
    seen.push([form, at(...inSquare), at(0, 0), at(99, 2050), at(100, 2050)]);
  }
  const size = { width: 1700, height: 2200 };
  const [, nearly] = seen[1] as [unknown, string];
  assert.match(nearly, /^12[78] 12[78] 12[78]$/);
  assert.deepEqual(seen, [
    [{ ...size, bits: 1, channels: 1 }, black, white, white, black],
    [{ ...size, bits: 8, channels: 1 }, nearly, white, white, nearly],
    [{ ...size, bits: 8, channels: 3 }, '255 0 0', white, white, '255 0 0'],
  ]);
  assert.deepEqual(
    events(),
    pages.map((record) => ({
      ...{ action: 'page.viewed', outcome: 'done', record },
      detail: { masked: false, from: 'drawn', restricted_kind: null },
    })),
  );
});

test('page: the second view comes from the cache, and two draws of one page give one PNG [LD-F-26, FR-P4-085]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  const first = await ask(pathOf(one));
  const [file, ...others] = inCache();
  assert.deepEqual(others, []);
  assert.ok(readFileSync(file ?? '').equals(first.body));
  let draws = 0;
  whileDrawing = () => (draws += 1);
  const second = await ask(pathOf(one));
  assert.equal(draws, 0);
  await pagePorts.cache.clear();
  const third = await ask(pathOf(one));
  assert.equal(draws, 1);
  assert.deepEqual([second.status, third.status], [200, 200]);
  assert.ok(second.body.equals(first.body) && third.body.equals(first.body));
  assert.deepEqual(second.headers['content-length'], String(first.body.length));
  assert.deepEqual(
    details().map((detail) => (detail as { from: string }).from),
    ['drawn', 'cache', 'drawn'],
  );
  // Another version of what draws makes another picture.
  server.sql(
    name,
    `UPDATE files.page SET drawing_version = 'pd2-pdfium7000-pil13.0.0' WHERE id = '${one ?? ''}'`,
  );
  await ask(pathOf(one));
  assert.equal((details().at(-1) as { from: string }).from, 'drawn');
  // A page without a mask leaves no object in the store.
  assert.deepEqual(objectsOf(one), []);
  assert.deepEqual(calls, Array(4).fill('session page.image'));
});

test('page: a PNG, a JPEG and the second frame of a TIFF are drawn at their own size [FR-P4-082]', async () => {
  const grey = [128, 128, 128];
  const picture = png({
    width: 3,
    height: 2,
    colourType: 0,
    rows: [
      [0, 255, 0],
      [255, 0, 255],
    ],
  });
  const photo = jpeg({ blocks: [[grey, grey]] });
  const fax = tiff([
    { width: 8, height: 1, data: Buffer.from([0xff]) },
    { width: 16, height: 2, data: Buffer.from([0x00, 0xff, 0xff, 0x00]) },
  ]);
  const [one, two, three] = [
    await put(picture, [[3, 2]], { kind: 'png' }),
    await put(photo, [[16, 8]], { kind: 'jpeg' }),
    await put(
      fax,
      [
        [8, 1],
        [16, 2],
      ],
      { kind: 'tiff' },
    ),
  ];
  const seen = [];
  for (const each of [one.pages[0], two.pages[0], three.pages[1]]) {
    const answer = await ask(pathOf(each));
    assert.equal(answer.status, 200, JSON.stringify(told()));
    seen.push(readPng(answer.body));
  }
  assert.deepEqual(
    seen.map(({ width, height, bits }) => [width, height, bits]),
    [
      [3, 2, 1],
      [16, 8, 8],
      [16, 2, 1],
    ],
  );
  assert.deepEqual(
    [seen[0]?.at(0, 0), seen[0]?.at(1, 0), seen[0]?.at(0, 1)],
    [black, white, white],
  );
  assert.deepEqual(
    [seen[2]?.at(0, 0), seen[2]?.at(8, 0), seen[2]?.at(0, 1)],
    [black, white, white],
  );
});

test('page: the response carries nosniff, a policy of none and sandbox, and inline without a name; it says no-store and no-referrer [SR-P4-025, SR-P4-026]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter], { givenName: `${person.familyName} EOB.pdf` });
  // Drawn, then from the cache; and what asks for a part of it or for a change gets all of it.
  for (const more of [{}, { range: 'bytes=0-9' }, { 'if-none-match': '*' }]) {
    const { status, headers, body } = await ask(pathOf(one), { more });
    assert.equal(status, 200);
    const { date, connection, 'keep-alive': kept, ...ours } = headers;
    assert.ok(date !== undefined && connection !== undefined && kept !== undefined);
    assert.deepEqual(ours, {
      'cache-control': 'no-store',
      'content-disposition': 'inline',
      'content-length': String(body.length),
      'content-security-policy': "default-src 'none'; sandbox",
      'content-type': 'image/png',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
  }
  const refused = await ask(pathOf(randomUUID()));
  assert.equal(refused.headers['cache-control'], 'no-store');
  assert.equal(refused.headers['x-content-type-options'], 'nosniff');
});

test('page: the route without a session is refused; a page fetched has its view event, and one that is not there for its caller is not found [FR-P4-021]', async () => {
  const {
    pages: [one],
    part,
  } = await put(oneBlack(), [letter]);
  assert.deepEqual(said(await ask(pathOf(one), { who: null })), [401, 'signed_out']);
  for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) {
    const { status, headers } = await ask(pathOf(one), { method });
    assert.deepEqual([status, headers.allow], [405, 'GET']);
  }
  for (const path of [`/api/page/${a1}`, pathOf('a'), pathOf(one, 'a')]) {
    assert.equal((await ask(path)).status, 404);
  }
  assert.deepEqual([calls, events()], [[], []]);

  // Under a practice that is not its own, for a person of another firm, and a page of nobody.
  for (const [path, who] of [
    [pathOf(one, a2), 'viewer'],
    [pathOf(one, b1), 'outsider'],
    [pathOf(one, 'firm'), 'firmwide'],
    [pathOf(randomUUID()), 'viewer'],
  ] as const) {
    assert.deepEqual(said(await ask(path, { who })), [404, 'not_found']);
  }
  assert.deepEqual(said(await ask(pathOf(one), { who: 'visitor' })), [403, 'refused']);
  for (const state of ['held', 'removed', 'quarantined']) {
    server.sql(name, `UPDATE files.part SET state = '${state}' WHERE id = '${part}'`);
    assert.deepEqual(said(await ask(pathOf(one))), [404, 'not_found'], state);
  }
  assert.ok(actions().every((action) => action === 'page.viewed refused'));
  assert.deepEqual([told(), inCache()], [[], []]);
});

test('page: no response holds a byte sequence of the PDF; a PDF carrying a script serves its page [FR-P4-082]', async () => {
  const script = 'app.alert\\(1\\)';
  const bytes = pdf({
    pages: [page(`0 g ${square}`)],
    catalogue: `/OpenAction<</S/JavaScript/JS(${script})>>`,
  });
  const {
    pages: [one],
  } = await put(bytes, [letter]);
  const { status, headers, body } = await ask(pathOf(one));
  assert.equal(status, 200);
  assert.equal(readPng(body).at(...inSquare), black);
  const all = Buffer.concat([Buffer.from(JSON.stringify(headers)), body]);
  for (let at = 0; at + 8 <= bytes.length; at += 1) {
    assert.equal(all.includes(bytes.subarray(at, at + 8)), false, 'bytes of the file were sent');
  }
});

test('page: with a mask proposed, a holder of file.view alone is refused and a holder of file.classify.confirm sees the page [FR-P4-142]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  assert.equal((await ask(pathOf(one))).status, 200);
  server.sql(name, mask(one, 'proposed', null));
  // It is in the cache, and refused all the same.
  assert.deepEqual(said(await ask(pathOf(one))), [403, 'refused']);
  const seen = await ask(pathOf(one), { who: 'confirmer' });
  assert.equal(readPng(seen.body).at(...inSquare), black);
  assert.deepEqual(actions(), ['page.viewed done', 'page.viewed refused', 'page.viewed done']);
  assert.deepEqual(new Set(events().map(({ record }) => record)), new Set([one]));
});

test('page: with a whole-page mask in force every point served is blank; the picture is never drawn without the blanking [FR-P4-143]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  const bare = await ask(pathOf(one));
  server.sql(name, mask(one, 'in_force', null));
  const { status, body } = await ask(pathOf(one));
  assert.equal(status, 200, JSON.stringify(told()));
  assert.equal(body.equals(bare.body), false);
  const { width, height, bits, at } = readPng(body);
  assert.deepEqual([width, height, bits], [1700, 2200, 1]);
  for (let top = 0; top < height; top += 7) {
    for (let left = 0; left < width; left += 7) assert.equal(at(left, top), white);
  }
});

test('page: an area mask in force blanks the area in the served picture and in the kept image, whose hash the row holds [FR-P4-144, FR-P4-085]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  // The left half of the square.
  const area = { left: 100, top: 2000, width: 50, height: 100 };
  server.sql(name, mask(one, 'in_force', area));
  const drawn = await ask(pathOf(one));
  assert.equal(drawn.status, 200, JSON.stringify(told()));
  const { at } = readPng(drawn.body);
  assert.deepEqual([at(149, 2050), at(150, 2050), at(149, 2000)], [white, black, white]);
  const row = pageRow(one);
  assert.deepEqual([row.hash, row.version], [sha256(drawn.body), 3]);
  assert.deepEqual(objectsOf(one), ['stored']);
  const opened = await database.inScope(tokenOf('viewer'), async (tx) => {
    const actor = { user: tx.principal.accountId };
    const pieces: Uint8Array[] = [];
    const kept = await fileService(ports).openObject(tx, String(row.image), actor);
    for await (const piece of kept) pieces.push(piece);
    return Buffer.concat(pieces);
  });
  assert.ok(opened.opened && opened.value.equals(drawn.body));

  whileDrawing = () => assert.fail('it was drawn again');
  const again = await ask(pathOf(one));
  await pagePorts.cache.clear();
  const kept = await ask(pathOf(one));
  assert.ok(again.body.equals(drawn.body) && kept.body.equals(drawn.body));
  const more = { masked: true, restricted_kind: null };
  assert.deepEqual(
    events().map(({ action, detail }) => [action, detail]),
    [
      ['page.viewed', { ...more, from: 'drawn' }],
      ['page.image_kept', {}],
      ['page.viewed', { ...more, from: 'cache' }],
      ['page.viewed', { ...more, from: 'kept' }],
    ],
  );
  assert.equal(pageRow(one).version, 3);
  // It is in the cache again.
  assert.equal(inCache().length, 1);
});

test('page: a kept masked image whose bytes were changed is refused with conflict and the log code, and the page is not redrawn around it [FR-P4-081]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  server.sql(name, mask(one, 'in_force', null));
  assert.equal((await ask(pathOf(one))).status, 200);
  const location = server.sql(
    name,
    `SELECT location FROM files.stored_object WHERE id = '${String(pageRow(one).image)}'`,
  );
  const path = join(storeRoot, location);
  const sealed = readFileSync(path);
  whileDrawing = () => assert.fail('it was drawn again');
  const lookAgain = async (): Promise<void> => {
    await pagePorts.cache.clear();
    lines.length = 0;
    assert.deepEqual(said(await ask(pathOf(one))), [409, 'conflict']);
    assert.deepEqual([actions().at(-1), inCache()], ['page.viewed done', []]);
  };
  const changed = Buffer.from(sealed);
  const at = changed.length - 5;
  changed[at] = (changed[at] ?? 0) ^ 1;
  writeFileSync(path, changed);
  await lookAgain();
  assert.deepEqual(told(), ['page.kept_image_differs integrity']);
  // The object is as it was stored, and is not the image that the row names.
  writeFileSync(path, sealed);
  server.sql(
    name,
    `UPDATE files.page SET image_hash = '\\x${'0a'.repeat(32)}' WHERE id = '${one ?? ''}'`,
  );
  await lookAgain();
  assert.deepEqual(told(), ['page.kept_image_differs']);
});

test('page: a picture in the cache that is not the kept image is not served, and goes [FR-P4-081]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  server.sql(name, mask(one, 'in_force', null));
  const right = await ask(pathOf(one));
  const [file = ''] = inCache();
  // As long as the right one.
  writeFileSync(file, Buffer.alloc(right.body.length, 'x'));
  const answer = await ask(pathOf(one));
  assert.deepEqual([said(answer), answer.headers['retry-after']], [[503, 'busy'], '1']);
  assert.deepEqual([told(), inCache()], [['page.cache_differs'], []]);
  assert.ok((await ask(pathOf(one))).body.equals(right.body));
});

test('page: a picture that leaves the cache or changes its length between the answer and the reading is busy [FR-P4-085]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  const right = await ask(pathOf(one));
  const { cache } = pagePorts;
  const open = cache.open.bind(cache);
  for (const change of [
    (file: string) => {
      rmSync(file);
    },
    (file: string) => {
      writeFileSync(file, 'shorter');
    },
  ]) {
    lines.length = 0;
    cache.open = (key) => {
      cache.open = open;
      change(inCache()[0] ?? '');
      return open(key);
    };
    assert.deepEqual(said(await ask(pathOf(one))), [503, 'busy']);
    assert.deepEqual(told(), ['page.cache_differs']);
    assert.ok((await ask(pathOf(one))).body.equals(right.body));
  }
});

test('page: a mask that is enlarged while the page is drawn leaves no older image behind [FR-P4-144]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  const half = { left: 100, top: 2000, width: 50, height: 100 };
  server.sql(name, mask(one, 'in_force', half));
  const older = server.sql(name, `SELECT id FROM files.page_mask WHERE page_id = '${one ?? ''}'`);
  whileDrawing = () => {
    server.sql(
      name,
      `${mask(one, 'in_force', { ...half, width: 100 }, older)}
       UPDATE files.page_mask SET state = 'replaced' WHERE id = '${older}'`,
    );
  };
  assert.deepEqual(said(await ask(pathOf(one))), [503, 'busy']);
  assert.deepEqual([pageRow(one).image, objectsOf(one)], [null, []]);
  assert.deepEqual(actions(), ['page.viewed done', 'page.image_kept refused']);
  whileDrawing = () => undefined;
  const { at } = readPng((await ask(pathOf(one))).body);
  assert.deepEqual([at(149, 2050), at(150, 2050)], [white, white]);
});

test('page: a masked picture that could not be kept is drawn again and kept by the next view [FR-P4-144]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  server.sql(name, mask(one, 'in_force', null));
  const { newKey } = keys.keys;
  keys.keys.newKey = () => Promise.resolve({ ok: false, reason: 'unavailable' });
  assert.deepEqual(said(await ask(pathOf(one))), [503, 'busy']);
  keys.keys.newKey = newKey;
  assert.deepEqual([inCache().length, objectsOf(one)], [1, []]);
  assert.equal((await ask(pathOf(one))).status, 200);
  assert.deepEqual(objectsOf(one), ['stored']);
});

test('page: under a new proposal the masks in force still cover, also when the bare picture is in the cache [FR-P4-143, FR-P4-085]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  assert.equal(readPng((await ask(pathOf(one))).body).at(...inSquare), black);
  server.sql(name, mask(one, 'in_force', null) + mask(one, 'proposed', null));
  const { status, body } = await ask(pathOf(one), { who: 'confirmer' });
  assert.equal(status, 200);
  assert.equal(readPng(body).at(...inSquare), white);
  assert.deepEqual(events().at(-1)?.detail, {
    ...{ masked: true, from: 'drawn', restricted_kind: null },
  });
  assert.deepEqual(objectsOf(one), []);
});

test('page: of two first views of a masked page one image is kept [FR-P4-144, FR-P4-085]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  server.sql(name, mask(one, 'in_force', null));
  const inStore = (await store.list()).length;
  const both = await Promise.all([ask(pathOf(one)), ask(pathOf(one))]);
  const statuses = both.map(({ status }) => status).sort();
  assert.ok(['200,200', '200,503'].includes(statuses.join()), statuses.join());
  assert.deepEqual(objectsOf(one), ['stored']);
  assert.equal((await store.list()).length, inStore + 1);
  assert.equal((await ask(pathOf(one))).status, 200);
});

test('page: one that says it is masked with no mask in force is never shown bare [FR-P4-143]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  assert.equal((await ask(pathOf(one))).status, 200);
  server.sql(name, `UPDATE files.page SET mask_state = 'in_force' WHERE id = '${one ?? ''}'`);
  assert.deepEqual(said(await ask(pathOf(one), { who: 'confirmer' })), [500, 'failed']);
  assert.deepEqual(actions(), ['page.viewed done', 'page.viewed failed']);
});

test('page: a masked page whose file is destroyed and whose image is not kept is not drawn [FR-P4-145]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  server.sql(name, mask(one, 'in_force', null));
  assert.equal((await ask(pathOf(one))).status, 200);
  whileDrawing = () => assert.fail('it was drawn');
  const destroyed = `UPDATE files.page SET unmasked_destroyed_at = clock_timestamp()`;
  server.sql(name, `${destroyed} WHERE id = '${one ?? ''}'`);
  // Its kept image still opens.
  assert.equal((await ask(pathOf(one))).status, 200);
  server.sql(
    name,
    `UPDATE files.page SET masked_image = NULL, image_hash = NULL, mask_state = 'none' WHERE id = '${one ?? ''}'`,
  );
  // Not from the cache either, where the picture still is.
  assert.equal(inCache().length, 1);
  assert.deepEqual(said(await ask(pathOf(one))), [409, 'conflict']);
  assert.deepEqual(told(), ['page.needs_remask']);
  assert.equal(actions().at(-1), 'page.viewed refused');
});

test("page: a ZIP's page is drawn, by the kind of the file that its document is of [FR-P4-082]", async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter], { kind: 'pdf', received: 'zip' });
  const answer = await ask(pathOf(one));
  assert.equal(answer.status, 200, JSON.stringify(told()));
  const { width, height, at } = readPng(answer.body);
  assert.deepEqual([width, height, at(150, 2050)], [...letter, black]);
});

test('page: a page of a document whose kind of file no row tells is a conflict with its log code [FR-P4-082]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter], { kind: null });
  assert.deepEqual(said(await ask(pathOf(one))), [409, 'conflict']);
  assert.deepEqual([told(), actions()], [['page.kind_unknown'], ['page.viewed refused']]);
  const row = await database.inScope(tokenOf('viewer'), ({ query }) =>
    query('SELECT file_kind FROM files.page_open($1)', [one]),
  );
  assert.deepEqual(row, { opened: true, value: [{ file_kind: null }] });
});

test('page: a page of a restricted document opens with the permission of its kind alone, and its event names the kind [FR-P4-130, FR-P4-131, LD-F-49]', async () => {
  const {
    pages: [one],
    part,
  } = await put(oneBlack(), [letter]);
  server.sql(
    name,
    `UPDATE files.part SET document_kind = 'fee_schedule', restricted_kind = 'fee_schedule' WHERE id = '${part}'`,
  );
  for (const who of ['viewer', 'confirmer', 'worker']) {
    assert.deepEqual(said(await ask(pathOf(one), { who })), [404, 'not_found'], who);
  }
  const seen = await ask(pathOf(one), { who: 'pricing' });
  assert.equal(seen.status, 200);
  assert.deepEqual(events().at(-1)?.detail, {
    ...{ masked: false, from: 'drawn', restricted_kind: 'fee_schedule' },
  });
  const ordinary = await put(oneBlack(), [letter]);
  const { pages } = ordinary;
  assert.deepEqual(said(await ask(pathOf(pages[0]), { who: 'pricing' })), [404, 'not_found']);
});

test('page: a turned page is as wide as its row is high, and a mask lies on the turned picture [FR-P4-082, FR-P4-144]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  // Before the turn it is in the cache, and is not taken from there afterwards.
  const straight = await ask(pathOf(one));
  assert.equal(readPng(straight.body).width, 1700);
  // A tilt alone makes another picture of the same size.
  const tilt = (by: number): string =>
    server.sql(
      name,
      `UPDATE files.page SET tilt_corrected = ${String(by)} WHERE id = '${one ?? ''}'`,
    );
  tilt(2.5);
  const leaning = await ask(pathOf(one));
  assert.equal(leaning.body.equals(straight.body), false);
  assert.equal(readPng(leaning.body).width, 1700);
  tilt(0);
  server.sql(name, `UPDATE files.page SET turn_corrected = 270 WHERE id = '${one ?? ''}'`);
  const other = readPng((await ask(pathOf(one))).body);
  assert.deepEqual([other.width, other.height, other.at(2050, 1550)], [2200, 1700, black]);
  server.sql(name, `UPDATE files.page SET turn_corrected = 90 WHERE id = '${one ?? ''}'`);
  const { at, width, height } = readPng((await ask(pathOf(one))).body);
  assert.deepEqual([width, height], [2200, 1700]);
  // The square at the foot on the left stands at the top on the left.
  assert.deepEqual([at(150, 150), at(150, 1550), at(2050, 150)], [black, white, white]);

  server.sql(name, mask(one, 'in_force', { left: 100, top: 100, width: 50, height: 100 }));
  const masked = await ask(pathOf(one));
  assert.equal(masked.status, 200, JSON.stringify(told()));
  const covered = readPng(masked.body);
  assert.deepEqual([covered.at(149, 150), covered.at(150, 150)], [white, black]);

  // Upside down and leaning, it is of the size that it was.
  const {
    pages: [next],
  } = await put(oneBlack(), [letter]);
  server.sql(
    name,
    `UPDATE files.page SET turn_corrected = 180, tilt_corrected = 2.5 WHERE id = '${next ?? ''}'`,
  );
  const tilted = readPng((await ask(pathOf(next))).body);
  assert.deepEqual([tilted.width, tilted.height, tilted.at(1550, 150)], [1700, 2200, black]);
});

/** A child that writes this answer and this file for each of two pages, whatever it is asked. */
function childThatSays(answer: unknown, points?: Uint8Array): Child {
  const out = mkdtempSync(join(folder, 'said-'));
  mkdirSync(join(out, 'pages'));
  writeFileSync(join(out, 'answer.json'), JSON.stringify(answer));
  for (const file of points ? ['0001.raw', '0002.raw'] : []) {
    writeFileSync(join(out, 'pages', file), points ?? '');
  }
  return { program: ['/bin/sh', '-c', 'cp -r "$0"/. "$2"', out], code: [] };
}
const drawnAnswer = (more: Record<string, unknown> = {}, count = 1) => ({
  ...{ version: 1, outcome: 'drawn', drawingVersion: 'pd1-pdfium7000-pil13.0.0' },
  pages: Array.from({ length: count }, (_, at) => ({
    ...{ number: at + 1, width: 2, height: 1, channels: 3, bytes: 6, ...more },
  })),
});

test('page: a child that fails is busy, and one that draws another size or refuses is a conflict, each with its log code [FR-P4-082]', async () => {
  const { pages } = await put(oneBlack(), [letter, letter]);
  const points = Buffer.alloc(6);
  // A link as long as the points, to a file that holds them.
  const linked = childThatSays(drawnAnswer(), points);
  const inPages = join(String(linked.program[3]), 'pages');
  rmSync(join(inPages, '0001.raw'));
  writeFileSync(join(inPages, '01.raw'), points);
  symlinkSync('01.raw', join(inPages, '0001.raw'));
  for (const [wrong, answer, code, of] of [
    [linked, [503, 'busy'], 'page.draw_failed answer_malformed'],
    [{ program: ['/bin/false'], code: [] }, [503, 'busy'], 'page.draw_failed crashed'],
    [childThatSays({}), [503, 'busy'], 'page.draw_failed answer_malformed'],
    [childThatSays(drawnAnswer()), [503, 'busy'], 'page.draw_failed answer_malformed'],
    // A byte too few, another page than the one asked for, and a second page beside it.
    [
      childThatSays(drawnAnswer(), points.subarray(1)),
      [503, 'busy'],
      'page.draw_failed answer_malformed',
    ],
    [childThatSays(drawnAnswer(), points), [503, 'busy'], 'page.draw_failed answer_malformed', 1],
    [childThatSays(drawnAnswer({}, 2), points), [503, 'busy'], 'page.draw_failed answer_malformed'],
    [childThatSays(drawnAnswer(), points), [409, 'conflict'], 'page.size_differs'],
    [
      childThatSays({ version: 1, outcome: 'refused', reason: 'broken' }),
      [409, 'conflict'],
      'page.draw_refused broken',
    ],
  ] as [Child, unknown[], string, number?][]) {
    [child, lines.length] = [wrong, 0];
    assert.deepEqual(said(await ask(pathOf(pages[of ?? 0]))), answer, code);
    assert.deepEqual([told(), inCache()], [[code], []]);
    assert.deepEqual(readdirSync(sandboxRoot), []);
  }
});

test('page: four pages are drawn at once, and a fifth is busy until one of them is done [FR-P4-082]', async () => {
  const release = join(folder, 'release');
  const { program } = childThatSays(drawnAnswer(), Buffer.alloc(6));
  child = {
    program: [
      ...['/bin/sh', '-c', 'until [ -e "$1" ]; do sleep 0.05; done; cp -r "$0"/. "$3"'],
      ...[String(program[3]), release],
    ],
    code: [],
  };
  const all = [];
  for (let at = 0; at < 5; at += 1) all.push((await put(oneBlack(), [[2, 1]])).pages[0]);
  const begun: string[] = [];
  whileDrawing = () => void begun.push('one');
  const four = all.slice(0, 4).map((one) => ask(pathOf(one)));
  try {
    await waitFor('four drawings', () => begun.length === 4);
    lines.length = 0;
    const fifth = await ask(pathOf(all[4]));
    assert.deepEqual([said(fifth), fifth.headers['retry-after']], [[503, 'busy'], '1']);
    assert.deepEqual([begun.length, told()], [4, []]);
  } finally {
    writeFileSync(release, '');
    await Promise.allSettled(four);
  }
  assert.deepEqual(
    (await Promise.all(four)).map(({ status }) => status),
    [200, 200, 200, 200],
  );
  assert.equal((await ask(pathOf(all[4]))).status, 200);
});

test('page: a file that is checked has its pages from the survey, and each is drawn at the size that was surveyed [FR-P4-082, FR-P4-051]', async () => {
  // One upright, one on its side, one that its file turns, and one of a size that is no whole number of points.
  const bytes = pdf({
    pages: [
      page(`0 g ${square}`),
      { box: '0 0 792 612', content: `0 g ${square}` },
      { box: letterBox, content: `0 g ${square}`, more: '/Rotate 90' },
      { box: '0 0 100.3 200.7', content: `0 g ${square}` },
    ],
  });
  const part = await checked({
    server,
    name,
    pooler,
    pageDrawChild: drawing,
    dispatch: dispatchOf(ports),
    ports,
    sandboxRoot,
    bytes,
  });
  const rows = JSON.parse(
    server.sql(
      name,
      `SELECT json_agg(json_build_array(id, width, height) ORDER BY file_page_number)
         FROM files.page WHERE part_id = '${part}'`,
    ),
  ) as [id: string, width: number, height: number][];
  assert.equal(rows.length, 4);
  const seen = [];
  for (const [id, width, height] of rows) {
    const answer = await ask(pathOf(id));
    assert.equal(answer.status, 200, JSON.stringify(told()));
    const drawn = readPng(answer.body);
    assert.deepEqual([drawn.width, drawn.height], [width, height]);
    seen.push([width, height]);
  }
  assert.deepEqual(seen.slice(0, 3), [
    [1700, 2200],
    [2200, 1700],
    [2200, 1700],
  ]);
  assert.deepEqual(new Set(actions().slice(-4)), new Set(['page.viewed done']));
});

test('page: an object that is not there is not found, a store or a key that is away is busy, and changed bytes are a conflict [FR-P4-081, ST-P4-023]', async () => {
  const {
    pages: [one],
    location,
    object,
  } = await put(oneBlack(), [letter]);
  whileDrawing = () => assert.fail('it was drawn');
  const refused = async (answer: unknown[], code: string): Promise<void> => {
    lines.length = 0;
    assert.deepEqual(said(await ask(pathOf(one))), answer, code);
    assert.deepEqual(told(), [code]);
    assert.deepEqual(readdirSync(sandboxRoot), []);
  };
  storeFails = true;
  await refused([503, 'busy'], 'page.object_missing store_unavailable');
  storeFails = false;
  const { openKey } = keys.keys;
  for (const [reason, answer, code] of [
    ['unavailable', [503, 'busy'], 'page.object_missing keys_unavailable'],
    ['destroyed', [404, 'not_found'], 'page.object_missing not_found'],
  ] as const) {
    keys.keys.openKey = () => Promise.resolve({ ok: false, reason });
    await refused([...answer], code);
  }
  keys.keys.openKey = openKey;
  const path = join(storeRoot, location);
  const sealed = readFileSync(path);
  const changed = Buffer.from(sealed);
  changed[changed.length - 5] = (changed.at(-5) ?? 0) ^ 1;
  writeFileSync(path, changed);
  await refused([409, 'conflict'], 'page.object_missing integrity');
  rmSync(path);
  await refused([404, 'not_found'], 'page.object_missing lost');
  server.sql(name, `UPDATE files.stored_object SET state = 'withheld' WHERE id = '${object}'`);
  await refused([404, 'not_found'], 'page.object_missing withheld');
});

test('page: the cache stays under its bound over 30 pages, the oldest are gone and every page still serves [FR-P4-085]', async () => {
  // One grey more on each page, so that no two pictures are the same.
  const marks = Array.from({ length: 30 }, (_, at) => at);
  const bytes = pdf({
    pages: marks.map((at) => ({
      ...{ box: '0 0 72 72', content: `${String(at / 40)} g 0 0 36 36 re f` },
    })),
  });
  const sizes = marks.map((): Size => [200, 200]);
  const { pages } = await put(bytes, sizes);
  const first = await ask(pathOf(pages[0]));
  // The first is of one bit; the others are of eight.
  const bytesHeld = (await ask(pathOf(pages[1]))).body.length * 8;
  const directory = mkdtempSync(join(folder, 'small-'));
  const cache = pageCache({ directory, bytes: bytesHeld });
  const small = appWith({ ...pagePorts, cache });
  const held = (): number[] =>
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((one) => one.isFile())
      .map((one) => statSync(join(one.parentPath, one.name)).size);
  const see = async (of: string | undefined): Promise<Buffer> => {
    const headers = { 'x-sample-token': tokenOf('viewer') };
    const answer = await small.inject({ method: 'GET', url: pathOf(of), headers });
    assert.equal(answer.statusCode, 200);
    return answer.rawPayload;
  };
  try {
    for (const each of pages) {
      const grey = readPng(await see(each)).at(50, 150);
      assert.equal(readPng(await see(each)).at(50, 150), grey);
      assert.ok(held().reduce((sum, size) => sum + size, 0) <= bytesHeld);
    }
    assert.ok(held().length >= 5 && held().length < 30, String(held().length));
    // The first went long ago, and the last is there.
    server.sql(
      name,
      'DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record; DELETE FROM audit.event',
    );
    assert.ok((await see(pages[0])).equals(first.body));
    await see(pages[29]);
    assert.deepEqual(
      details().map((detail) => (detail as { from: string }).from),
      ['drawn', 'cache'],
    );
  } finally {
    await small.close();
  }
});

test('page: one that the cache does not take is shown all the same, and a masked one is not until it can be kept [FR-P4-085, FR-P4-144]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  const cache = pageCache({ directory: cacheRoot, bytes: 10 });
  const other = appWith({ ...pagePorts, cache });
  const see = () =>
    other.inject({
      ...{ method: 'GET', url: pathOf(one), headers: { 'x-sample-token': tokenOf('viewer') } },
    });
  try {
    const bare = await see();
    assert.equal(bare.statusCode, 200);
    assert.equal(readPng(bare.rawPayload).at(...inSquare), black);
    assert.deepEqual(told(), ['page.cache_full']);
    server.sql(name, mask(one, 'in_force', null));
    const masked = await see();
    assert.deepEqual([masked.statusCode, masked.json<{ answer: string }>().answer], [503, 'busy']);
    assert.deepEqual(objectsOf(one), []);
  } finally {
    await other.close();
  }
});

test('page: a directory of the runs that is away is busy, and is told without its path [FR-P4-082, SR-P4-028]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  const away = `${sandboxRoot}.away`;
  renameSync(sandboxRoot, away);
  writeFileSync(sandboxRoot, 'no directory');
  try {
    assert.deepEqual(said(await ask(pathOf(one))), [503, 'busy']);
    assert.deepEqual(told(), ['page.draw_failed storage_unavailable']);
  } finally {
    rmSync(sandboxRoot);
    renameSync(away, sandboxRoot);
  }
});

test('page: as an operation it gives neither the picture nor what it is drawn from, and nobody keeps an image over HTTP [ADR-040, FR-P4-142]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  server.sql(name, mask(one, 'in_force', null));
  const body = { practice: a1, page: one };
  const answer = await ask('/api/op/page.image', { method: 'POST', body });
  const { output } = JSON.parse(answer.body.toString()) as { output: Record<string, unknown> };
  assert.deepEqual(Object.keys(output).sort(), ['cache_key', 'from', 'masked']);
  const keep = { ...body, version: 2, image_hash: '0a'.repeat(32) };
  const kept = await ask('/api/op/page.keep', { method: 'POST', body: keep });
  assert.deepEqual(said(kept), [404, 'not_found']);
  assert.deepEqual(actions(), ['page.viewed done']);
});

test('page: with a seeded file name on the part, the log, the headers and every error of the route hold no part of it [SR-P4-028]', async () => {
  const givenName = `${person.familyName} ${person.givenName} ${person.memberNumber}.pdf`;
  const {
    pages: [one],
  } = await put(oneBlack(), [letter], { givenName });
  const answers = [await ask(pathOf(one)), await ask(pathOf(one)), await ask(pathOf(one, a2))];
  server.sql(name, mask(one, 'proposed', null));
  answers.push(await ask(pathOf(one)));
  server.sql(name, mask(one, 'in_force', null));
  child = { program: ['/bin/false'], code: [] };
  answers.push(await ask(pathOf(one)));
  assert.deepEqual(
    answers.map(({ status }) => status),
    [200, 200, 404, 403, 503],
  );
  const all = [
    ...lines,
    ...answers.flatMap(({ headers, status, body }) => [
      JSON.stringify(headers),
      status === 200 ? '' : body.toString(),
    ]),
  ].join('\n');
  for (const secret of [
    ...[person.familyName, person.givenName, person.memberNumber, '.pdf', '/api/page'],
    ...[one ?? '', folder],
  ]) {
    assert.equal(all.includes(secret), false, 'something was told');
  }
  const done = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter(({ code }) => code === 'request.done');
  assert.deepEqual(new Set(done.map(({ op }) => op)), new Set(['page.image']));
});

test('page: without what draws them there is no route to a page, and the operation finds none [LD-F-15]', async () => {
  const {
    pages: [one],
  } = await put(oneBlack(), [letter]);
  const other = appWith(null);
  const headers = { 'x-sample-token': tokenOf('viewer') };
  const got = await other.inject({ method: 'GET', url: pathOf(one), headers });
  assert.deepEqual([got.statusCode, got.json()], [404, { error: 'not_found' }]);
  const asked = await other.inject({
    ...{ method: 'POST', url: '/api/op/page.image', headers },
    payload: { practice: a1, page: one },
  });
  await other.close();
  assert.equal(asked.json<{ answer: string }>().answer, 'not_found');
});
