import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { catalogue } from '@rcm/catalogue';
import { openDatabase, type Database } from '@rcm/data';
import { dispatcher, unrecordedTo, type Call, type Result } from '@rcm/dispatcher';
import { fileActions, fileOperations, placeNotKnown, type UploadPorts } from '@rcm/file-service';
import { createLogger } from '@rcm/logger';
import { directoryStore } from '@rcm/object-store';
import { people } from '@rcm/synthetic';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import type { FastifyInstance } from 'fastify';
import { createApp } from './app.ts';
import { a1, a2, noNote as nowhere, sampleTokenOf, tokenOf } from './test-support/samples.ts';
import { memoryKeys, roleOfMoverEnds, uploadRows, uploadsFixture } from './test-support/uploads.ts';

const MiB = 1_048_576;
const server = startServer();
let name: string;
let database: Database;
let app: FastifyInstance;
let port: number;
/** What this file wrote to the log. */
const lines: string[] = [];
const log = createLogger({ service: 'api', build: 'dev' }, (line) => void lines.push(line));
/** Every call that the dispatcher was given. */
const calls: string[] = [];

const folder = mkdtempSync(join(tmpdir(), 'rcm-upload-route-'));
for (const part of ['store', 'quarantine']) mkdirSync(join(folder, part));
const store = directoryStore(join(folder, 'store'));
const ports: UploadPorts = {
  ...memoryKeys,
  store,
  quarantine: {
    directory: join(folder, 'quarantine'),
    space: () => Promise.resolve({ free: 1e12, size: 1e12 }),
  },
  acceptedHashes: null,
  whereFrom: placeNotKnown,
  logger: log,
};

before(async () => {
  name = await productDatabase(server);
  server.sql(name, uploadsFixture);
  await bringRows(server, name, uploadRows(ports));
  const pooler = await productPooler(server);
  database = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables,
    connections: 2,
    onUnrecorded: unrecordedTo(log),
  });
  const registry = catalogue(fileOperations(ports), fileActions);
  assert.ok(registry.ok);
  const { dispatch } = dispatcher({ registry, database, logger: log });
  app = createApp(log, 'dev', {
    operations: {
      dispatch: (call) => (calls.push(call.name), dispatch(call)),
      tokenOf: sampleTokenOf,
    },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  ({ port } = app.server.address() as AddressInfo);
});
after(async () => {
  await app.close();
  await database.end();
  server.stop();
  rmSync(folder, { recursive: true, force: true });
});

interface Sent {
  method?: string;
  path?: string;
  who?: string | null;
  /** Null for none. */
  type?: string | null;
  key?: string | null;
  isChunked?: boolean;
  encoding?: string;
}
interface Answered {
  status: number | undefined;
  headers: Record<string, unknown>;
  body: unknown;
}
/** One request over a socket, with a key of its own unless a test gives one. */
async function send(path: string, body: Uint8Array, sent: Sent = {}): Promise<Answered> {
  const { method = 'PUT', who = 'worker', type = 'application/octet-stream' } = sent;
  const { key = randomUUID(), isChunked = false, encoding } = sent;
  const headers = {
    ...(isChunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': String(body.length) }),
    ...(type !== null && { 'content-type': type }),
    ...(encoding !== undefined && { 'content-encoding': encoding }),
    ...(who !== null && { 'x-sample-token': tokenOf(who) }),
    ...(key !== null && { 'idempotency-key': key }),
  };
  const asked = request({ host: '127.0.0.1', port, method, path, headers });
  // The server may answer a body that is too large before it has read all of it.
  asked.on('error', () => undefined);
  asked.end(body);
  const [answer] = (await once(asked, 'response')) as [
    AsyncIterable<Buffer> & { statusCode?: number; headers: Record<string, unknown> },
  ];
  let said = '';
  for await (const chunk of answer) said += chunk.toString();
  return { status: answer.statusCode, headers: answer.headers, body: said && JSON.parse(said) };
}
const pathOf = (upload: string, offset: number | string, practice = a1): string =>
  `/api/upload/${practice}/${upload}/${String(offset)}`;
const put = (upload: string, offset: number, body: Uint8Array, sent: Sent = {}) =>
  send(pathOf(upload, offset), body, sent);
const operation = (called: string, input: unknown, who = 'worker') =>
  send(`/api/op/file.upload.${called}`, Buffer.from(JSON.stringify(input)), {
    method: 'POST',
    type: 'application/json',
    who,
  });
async function begun(declared_size: number, who = 'worker'): Promise<string> {
  const { status, body } = await operation('begin', { practice: a1, declared_size }, who);
  const { output } = body as { output?: { outcome: string; upload: string } };
  assert.deepEqual([status, output?.outcome], [200, 'begun'], JSON.stringify(body));
  return output?.upload ?? '';
}
/** The status and the body, which is all a test looks at but for the headers it names. */
const said = ({ status, body }: Answered): unknown[] => [status, body];
const stored = (bytes_stored: number): unknown[] => [
  200,
  { answer: 'ok', output: { outcome: 'stored', bytes_stored } },
];
const chunkFile = (upload: string): string => join(folder, 'quarantine', `${upload}.chunks`);
const bytesStored = (upload: string): string =>
  server.sql(name, `SELECT state || ' ' || bytes_stored FROM files.upload WHERE id = '${upload}'`);

const signedOut = [401, { answer: 'signed_out', words: 'You are not signed in.' }];
const notFound = [404, { answer: 'not_found', words: 'This was not found.' }];
const noRoute = [404, { error: 'not_found' }];

/** The bytes that were sent whole, each piece of which the log is searched for. */
const brought: Buffer[] = [];
const [person] = people(33, 1);
assert.ok(person);
const fileName = `${person.familyName} ${person.givenName} EOB.pdf`;

test("route: a chunk sent as bytes reaches file.upload.chunk and the answer is the operation's [FR-P4-001]", async () => {
  const bytes = randomBytes(MiB + 3);
  brought.push(bytes);
  const upload = await begun(bytes.length);
  const first = await put(upload, 0, bytes.subarray(0, MiB));
  assert.deepEqual(said(first), stored(MiB));
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.ok(readFileSync(chunkFile(upload)).equals(bytes.subarray(0, MiB)));
  // One whose length is not told beforehand is a chunk as well.
  const rest = await put(upload, MiB, bytes.subarray(MiB), { isChunked: true });
  assert.deepEqual(said(rest), stored(MiB + 3));
  assert.ok(readFileSync(chunkFile(upload)).equals(bytes));

  assert.deepEqual(await store.list(), []);
  const input = { practice: a1, upload, file_name: fileName };
  const { status, body } = await operation('complete', input);
  const { output } = body as { output: Record<string, unknown> };
  assert.deepEqual([status, output.outcome], [200, 'received']);
  assert.equal((await store.list()).length, 1);
  assert.equal(server.sql(name, 'SELECT file_name FROM files.received_file'), fileName);
});

test('route: the same chunk with the same Idempotency-Key is replayed, not stored twice [FR-P4-030]', async () => {
  const bytes = randomBytes(300);
  const upload = await begun(300);
  const key = randomUUID();
  assert.deepEqual(said(await put(upload, 0, bytes.subarray(0, 100), { key })), stored(100));
  assert.deepEqual(said(await put(upload, 0, bytes.subarray(0, 100), { key })), [
    200,
    { answer: 'ok', replayed: true, made: { outcome: 'stored', bytes_stored: 100 } },
  ]);
  assert.equal(bytesStored(upload), 'open 100');
  const again = await put(upload, 0, bytes.subarray(0, 100));
  assert.deepEqual(said(again), [
    409,
    { answer: 'conflict', words: 'This does not fit what is stored now.' },
  ]);
  for (const none of [null, 'no key']) {
    assert.deepEqual(said(await put(upload, 100, bytes.subarray(100), { key: none })), [
      400,
      {
        answer: 'key_missing',
        words: 'This change came without the key that keeps it from being made twice.',
      },
    ]);
  }
  assert.equal(bytesStored(upload), 'open 100');
  assert.ok(readFileSync(chunkFile(upload)).equals(bytes.subarray(0, 100)));
});

test('route: a chunk is 8 MiB at most, of exactly that type, and from 1 byte on [FR-P4-030]', async () => {
  const most = 8 * MiB;
  const bytes = randomBytes(most + 1);
  const upload = await begun(most + 1);
  const before = calls.length;
  for (const isChunked of [false, true]) {
    const tooLarge = await put(upload, 0, bytes, { isChunked });
    assert.deepEqual(said(tooLarge), [413, { error: 'bad_request' }]);
    assert.equal(tooLarge.headers['cache-control'], 'no-store');
  }
  for (const type of [
    null,
    'application/json',
    'text/plain',
    'application/octet-stream; charset=utf-8',
    'application/octet-streams',
    'APPLICATION/OCTET-STREAM',
    'multipart/form-data; boundary=a',
  ]) {
    const refused = await put(upload, 0, Buffer.from('{"a":1}'), { type });
    assert.deepEqual(said(refused), [415, { error: 'bad_request' }], String(type));
  }
  assert.equal(calls.length, before);

  const empty = await put(upload, 0, Buffer.alloc(0));
  assert.deepEqual(said(empty), [
    400,
    {
      answer: 'invalid_input',
      words: 'Something that was sent is not in the right form.',
      fields: ['bytes'],
    },
  ]);
  assert.equal(bytesStored(upload), 'open 0');
  assert.deepEqual(said(await put(upload, 0, bytes.subarray(0, most))), stored(most));
  assert.ok(readFileSync(chunkFile(upload)).equals(bytes.subarray(0, most)));
});

test('route: a body that is encoded is refused unread, after the method, the token and the type [FR-P4-001]', async () => {
  const before = calls.length;
  const body = gzipSync('a file');
  const unsupported = [415, { error: 'bad_request' }];
  for (const encoding of ['gzip', 'identity', 'br, gzip', '']) {
    assert.deepEqual(said(await put(nowhere, 0, body, { encoding })), unsupported, encoding);
  }
  const encoding = 'gzip';
  assert.equal((await put(nowhere, 0, body, { encoding, method: 'POST' })).status, 405);
  assert.deepEqual(said(await put(nowhere, 0, body, { encoding, who: null })), signedOut);
  assert.equal((await put(nowhere, 0, body, { encoding, type: null })).status, 415);
  // One that is never sent in full is answered at once.
  const { answer, took } = await heldOpen(
    [
      `PUT ${pathOf(nowhere, 0)} HTTP/1.1`,
      'Host: a',
      'Content-Length: 1000',
      'Content-Type: application/octet-stream',
      'Content-Encoding: gzip',
      `X-Sample-Token: ${tokenOf('worker')}`,
      '',
      'a little of it',
    ].join('\r\n'),
  );
  assert.match(answer, /^HTTP\/1\.1 415 .*\r\nconnection: close\r\n/s);
  assert.ok(took < 5000, `it took ${String(took)} ms`);
  assert.equal(calls.length, before);
});

/** Writes a text and leaves the connection open, and gives all that came until it was closed. */
async function heldOpen(text: string): Promise<{ answer: string; took: number }> {
  const socket = connect(port, '127.0.0.1');
  let answer = '';
  socket.on('data', (chunk) => (answer += chunk.toString()));
  // It is cut while it writes.
  socket.on('error', () => undefined);
  await once(socket, 'connect');
  const started = performance.now();
  socket.write(text);
  await new Promise((resolve) => socket.once('close', resolve));
  return { answer, took: performance.now() - started };
}

test('route: a chunk without a token is signed_out and its body is not read [SR-P4-021]', async () => {
  const before = calls.length;
  const head = (...more: string[]): string =>
    [
      `PUT ${pathOf(nowhere, 0)} HTTP/1.1`,
      'Host: a',
      `Content-Length: ${String(8 * MiB)}`,
      ...more,
      '',
      'a little of it',
    ].join('\r\n');
  // Nor is it said that the type is wrong.
  for (const type of ['application/octet-stream', 'text/plain']) {
    const { answer, took } = await heldOpen(head(`Content-Type: ${type}`, ''));
    assert.match(answer, /^HTTP\/1\.1 401 .*\r\nconnection: close\r\n/s);
    assert.match(answer, /\{"answer":"signed_out","words":"You are not signed in\."\}$/);
    // The rest of the body would be waited for until the limit of a request, ten seconds.
    assert.ok(took < 5000, `it took ${String(took)} ms`);
  }
  for (const who of [null, 'nobody']) {
    assert.deepEqual(said(await put(nowhere, 0, Buffer.from('ab'), { who })), signedOut);
  }
  assert.equal(calls.length, before + 1);

  // An app that is given no `tokenOf`, or one that gives an empty text, asks nobody.
  for (const given of [undefined, () => undefined, () => '']) {
    const dispatch = (): Promise<Result> => assert.fail('it was dispatched');
    const one = createApp(log, 'dev', { operations: { dispatch, tokenOf: given } });
    const answer = await one.inject({
      method: 'PUT',
      url: pathOf(nowhere, 0),
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('ab'),
    });
    assert.deepEqual([answer.statusCode, answer.json()], signedOut);
    assert.equal(answer.headers['cache-control'], 'no-store');
  }
});

test('route: a chunk whose body breaks off, or is not all there, reaches no operation [SR-P4-021]', async () => {
  const before = calls.length;
  const socket = connect(port, '127.0.0.1');
  socket.write(
    [
      `PUT ${pathOf(nowhere, 0)} HTTP/1.1`,
      'Host: a',
      'Content-Length: 1000',
      'Content-Type: application/octet-stream',
      `X-Sample-Token: ${tokenOf('worker')}`,
      '',
      'a little of it',
    ].join('\r\n'),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  socket.destroy();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls.length, before);
  assert.equal(lines.join('').includes('error.unhandled'), false);
});

test('route: a chunk of another user is not found, and one after the permission is gone is refused [SR-P4-021]', async () => {
  const upload = await begun(4);
  assert.deepEqual(said(await put(upload, 0, Buffer.from('ab'))), stored(2));
  for (const who of ['colleague', 'outsider']) {
    assert.deepEqual(said(await put(upload, 2, Buffer.from('cd'), { who })), notFound, who);
  }
  assert.deepEqual(said(await send(pathOf(upload, 2, a2), Buffer.from('cd'))), notFound);
  const refused = [403, { answer: 'refused', words: 'You cannot do this.' }];
  assert.deepEqual(said(await put(upload, 2, Buffer.from('cd'), { who: 'visitor' })), refused);

  const own = await begun(4, 'mover');
  assert.deepEqual(said(await put(own, 0, Buffer.from('ab'), { who: 'mover' })), stored(2));
  server.sql(name, roleOfMoverEnds);
  assert.deepEqual(said(await put(own, 2, Buffer.from('cd'), { who: 'mover' })), refused);
  assert.deepEqual([bytesStored(upload), bytesStored(own)], ['open 2', 'open 2']);
});

test('route: a method that is not PUT is told so, and an address of another form is none [FR-P4-001]', async () => {
  const before = calls.length;
  for (const method of ['GET', 'POST', 'DELETE', 'PATCH', 'OPTIONS']) {
    // Whoever asks, and whatever they send.
    for (const more of [{}, { who: null }, { type: 'application/json' }]) {
      const refused = await put(nowhere, 0, Buffer.from('ab'), { method, ...more });
      assert.deepEqual(said(refused), [405, { error: 'method_not_allowed' }], method);
      assert.equal(refused.headers.allow, 'PUT');
      assert.equal(refused.headers['cache-control'], 'no-store');
    }
  }
  for (const path of [
    pathOf(nowhere, '1234567890'),
    pathOf(nowhere, ''),
    pathOf(nowhere, '-1'),
    pathOf(nowhere, '1.5'),
    pathOf(nowhere, '1e3'),
    pathOf(nowhere, '0x1'),
    pathOf(nowhere, '0%0a'),
    pathOf('no-uuid', 0),
    pathOf(`${nowhere}0`, 0),
    pathOf(nowhere.toUpperCase(), 0),
    pathOf('..%2f..%2fquarantine', 0),
    pathOf(nowhere, 0, 'no-uuid'),
    pathOf(nowhere, 0, `0${a1}`),
    `${pathOf(nowhere, 0)}/`,
    `${pathOf(nowhere, 0)}/0`,
    `/api/upload/${a1}/${nowhere}`,
    '/api/upload',
  ]) {
    for (const who of ['worker', null]) {
      assert.deepEqual(said(await send(path, Buffer.from('ab'), { who })), noRoute, path);
    }
  }
  assert.equal(calls.length, before);
});

test('route: the dispatcher is given the bytes as base64 with what the address says, and no more [FR-P4-001]', async () => {
  const given: Call[] = [];
  const dispatch = (call: Call): Promise<Result> => {
    given.push(call);
    return Promise.resolve({ answer: 'busy' });
  };
  const one = createApp(log, 'dev', { operations: { dispatch, tokenOf: () => 'the token' } });
  const key = randomUUID();
  const answer = await one.inject({
    method: 'PUT',
    url: `${pathOf(nowhere, '000000120')}?offset=7&name=file.upload.cancel`,
    headers: {
      'content-type': 'application/octet-stream',
      'idempotency-key': key,
      'x-forwarded-for': '198.51.100.7',
    },
    payload: Buffer.from([0, 255, 10, 13, 128]),
    remoteAddress: '203.0.113.9',
  });
  assert.deepEqual(given, [
    {
      name: 'file.upload.chunk',
      caller: 'session',
      token: 'the token',
      input: { practice: a1, upload: nowhere, offset: 120, bytes: 'AP8KDYA=' },
      key,
      origin: { sourceAddress: '203.0.113.9' },
    },
  ]);
  assert.deepEqual([answer.statusCode, answer.headers['retry-after']], [503, '1']);
});

test('route: an app without operations, or told to have no uploads, has no way to a chunk [LD-F-15]', async () => {
  const dispatch = (): Promise<Result> => Promise.resolve({ answer: 'ok', output: {} });
  const operations = { dispatch, tokenOf: () => 'the token' };
  for (const [options, status] of [
    [{}, 404],
    [{ operations, uploads: false }, 404],
    [{ operations }, 200],
  ] as const) {
    const answer = await createApp(log, 'dev', options).inject({
      method: 'PUT',
      url: pathOf(nowhere, 0),
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('ab'),
    });
    assert.equal(answer.statusCode, status);
  }
});

test('route: bytes are taken by the route of a chunk alone [ADR-040]', async () => {
  const sent = { method: 'POST', type: 'application/octet-stream' };
  const answer = await send('/api/op/file.upload.begin', Buffer.from('{}'), sent);
  assert.deepEqual(said(answer), [415, { error: 'bad_request' }]);
});

// The last test of the file: it reads what every one above it wrote.
test("route: the log of a chunk holds the route's name, the status and the time, and no byte, name or path [SR-P4-028]", () => {
  const all = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const ofChunks = all.filter(({ op }) => op === 'upload.chunk');
  assert.ok(ofChunks.length > 30);
  for (const line of ofChunks) {
    const { status, ms, request: id, ...rest } = line;
    assert.deepEqual(Object.keys(rest), ['time', 'level', 'service', 'build', 'code', 'op']);
    assert.deepEqual([rest.level, rest.code], ['info', 'request.done']);
    assert.match(String(id), /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    assert.deepEqual([typeof status, typeof ms], ['number', 'number']);
  }
  assert.equal(
    all.some((line) => 'dropped' in line),
    false,
  );
  const text = lines.join('');
  for (const secret of [
    ...[folder, 'quarantine/', 'store/', '.chunks', '/api/', a1, nowhere],
    ...[fileName, person.familyName, person.givenName, 'EOB', tokenOf('worker')],
  ]) {
    assert.equal(text.includes(secret), false, 'the log holds something that was sent');
  }
  assert.ok(brought.length > 0);
  for (const bytes of brought) {
    for (const form of ['base64', 'hex', 'latin1'] as const) {
      const start = bytes.subarray(0, 12).toString(form);
      assert.equal(text.includes(start), false, 'the log holds bytes of a body');
    }
  }
});
