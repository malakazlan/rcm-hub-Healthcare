import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  fstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { catalogue } from '@rcm/catalogue';
import { openDatabase, type Database } from '@rcm/data';
import { dispatcher, unrecordedTo, type Call, type Result } from '@rcm/dispatcher';
import { fileActions, fileOperations, type UploadPorts } from '@rcm/file-service';
import { createLogger } from '@rcm/logger';
import { directoryStore, ObjectStoreError } from '@rcm/object-store';
import { people } from '@rcm/synthetic';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import type { FastifyInstance } from 'fastify';
import { createApp } from './app.ts';
import {
  downloadsFixture,
  letterWith,
  openingKeys,
  type Stored,
} from './test-support/downloads.ts';
import { a1, a2, sampleTokenOf, tokenOf } from './test-support/samples.ts';
import { roleOfMoverEnds, uploadRows } from './test-support/uploads.ts';

const server = startServer();
let name: string;
let database: Database;
let app: FastifyInstance;
let port: number;
const lines: string[] = [];
const log = createLogger({ service: 'api', build: 'dev' }, (line) => void lines.push(line));
/** Every call that the dispatcher was given, and what a test does before it is answered. */
const calls: string[] = [];
let beforeCall: (call: Call) => void = () => undefined;
/** An answer in place of the dispatcher's, where a test gives one. */
let answerFor: (call: Call) => Result | undefined = () => undefined;
/** Whether the disk of the store fails. */
let storeFails = false;
/** Where every call comes from. */
let place: ReturnType<UploadPorts['whereFrom']> = 'us';

const folder = mkdtempSync(join(tmpdir(), 'rcm-download-route-'));
for (const part of ['store', 'quarantine', 'downloads']) mkdirSync(join(folder, part));
const downloads = join(folder, 'downloads');
const store = directoryStore(join(folder, 'store'));
const ports: UploadPorts = {
  ...openingKeys(),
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
  whereFrom: () => place,
  logger: log,
};

const appWith = (directory: string | null): FastifyInstance => {
  const registry = catalogue(fileOperations(ports), fileActions);
  assert.ok(registry.ok);
  const { dispatch } = dispatcher({ registry, database, logger: log });
  return createApp(log, 'dev', {
    operations: {
      dispatch: (call): Promise<Result> => {
        calls.push(`${call.caller} ${call.name}`);
        beforeCall(call);
        const given = answerFor(call);
        return given === undefined ? dispatch(call) : Promise.resolve(given);
      },
      tokenOf: sampleTokenOf,
    },
    downloads: directory,
  });
};

before(async () => {
  name = await productDatabase(server);
  server.sql(name, downloadsFixture);
  await bringRows(server, name, uploadRows(ports));
  const pooler = await productPooler(server);
  database = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables,
    connections: 2,
    onUnrecorded: unrecordedTo(log),
  });
  app = appWith(downloads);
  await app.listen({ host: '127.0.0.1', port: 0 });
  ({ port } = app.server.address() as AddressInfo);
});
beforeEach(() => {
  [calls.length, lines.length, place] = [0, 0, 'us'];
  [beforeCall, answerFor, storeFails] = [() => undefined, () => undefined, false];
  server.sql(
    name,
    `DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record; DELETE FROM audit.event;
     UPDATE identity.role_grant SET state = 'in_force', ended_at = NULL WHERE state = 'ended'`,
  );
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
/** One request over a socket. */
const ask = (
  path: string,
  {
    method = 'GET',
    who = 'worker',
    body,
  }: { method?: string; who?: string | null; body?: unknown } = {},
): Promise<Answered> =>
  new Promise((resolve, reject) => {
    const headers = {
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
        resolve({
          status: answer.statusCode,
          headers: answer.headers,
          body: Buffer.concat(pieces),
        });
      });
    });
    asked.on('error', reject);
    asked.end(body === undefined ? undefined : JSON.stringify(body));
  });
const [person] = people(40, 1);
assert.ok(person);
const givenName = `${person.familyName} ${person.givenName} EOB.pdf`;
const letter = (bytes: Uint8Array): Promise<Stored> =>
  letterWith({ database, sql: (text) => server.sql(name, text), ports }, bytes, givenName);
async function ticketFor(part: string, who = 'worker'): Promise<{ ticket: string; name: string }> {
  const { body } = await ask('/api/op/file.download.ticket', {
    ...{ method: 'POST', who, body: { practice: a1, part } },
  });
  const { output } = JSON.parse(body.toString()) as {
    output: { outcome: string; ticket: string; name: string };
  };
  assert.equal(output.outcome, 'issued', body.toString());
  return output;
}
const pathOf = (ticket: string, practice = a1): string => `/api/download/${practice}/${ticket}`;
const said = ({ status, body }: Answered): unknown[] => [status, JSON.parse(body.toString())];
const notFound = [404, { answer: 'not_found', words: 'This was not found.' }];
const stateOf = (object: string): string =>
  server.sql(name, `SELECT state FROM files.stored_object WHERE id = '${object}'`);
const events = (): { action: string; outcome: string; detail: Record<string, unknown> | null }[] =>
  JSON.parse(
    server.sql(
      name,
      `SELECT coalesce(json_agg(json_build_object('action', action, 'outcome', outcome, 'detail', detail) ORDER BY id), '[]')
         FROM audit.event`,
    ),
  ) as never;
const actions = (): string[] => events().map(({ action, outcome }) => `${action} ${outcome}`);
/** The files of the directory of the downloads that this process holds open, named or not. */
const heldOpen = (): { descriptor: number; path: string }[] =>
  readdirSync('/proc/self/fd').flatMap((descriptor) => {
    try {
      const path = readlinkSync(`/proc/self/fd/${descriptor}`);
      return path.startsWith(downloads) ? [{ descriptor: Number(descriptor), path }] : [];
    } catch {
      // It was closed while the list was read.
      return [];
    }
  });
/** No file with a name, and soon after the answer none that is open. */
async function nothingLeft(): Promise<void> {
  assert.deepEqual(readdirSync(downloads), []);
  if (process.platform !== 'linux') return;
  for (let turn = 0; heldOpen().length > 0 && turn < 200; turn += 1) await setTimeout(10);
  assert.deepEqual(heldOpen(), []);
}
const breakByte = (location: string): void => {
  const path = join(folder, 'store', location);
  const sealed = readFileSync(path);
  const at = sealed.length - 5;
  sealed[at] = (sealed[at] ?? 0) ^ 1;
  writeFileSync(path, sealed);
};

test('route: a ticket gives the original bytes under a name of ours, with nosniff, CSP sandbox, no-store and no-referrer [SR-P4-025, SR-P4-026, FR-P4-084]', async () => {
  const bytes = randomBytes(300_000);
  const { part, object } = await letter(bytes);
  const { ticket, name: file } = await ticketFor(part);
  const { status, headers, body } = await ask(pathOf(ticket));
  assert.equal(status, 200);
  assert.ok(body.equals(bytes));
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  assert.match(file, new RegExp(`^denial_letter-${day}-[0-9a-f]{8}\\.pdf$`));
  const { date, connection, 'keep-alive': kept, ...ours } = headers;
  assert.ok(date !== undefined && connection !== undefined && kept !== undefined);
  assert.deepEqual(ours, {
    'cache-control': 'no-store',
    'content-disposition': `attachment; filename="${file}"`,
    'content-length': '300000',
    'content-security-policy': "default-src 'none'; sandbox",
    'content-type': 'application/pdf',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  await nothingLeft();
  assert.equal(stateOf(object), 'stored');
  const [, , sent, ...more] = events();
  assert.deepEqual(more, []);
  assert.deepEqual(actions(), ['ticket.issued done', 'ticket.used done', 'file.downloaded done']);
  assert.deepEqual([sent?.detail?.size, sent?.detail?.reference], [300_000, file.slice(-12, -4)]);

  // A used one, one of nobody, and none at all.
  assert.deepEqual(said(await ask(pathOf(ticket))), notFound);
  assert.deepEqual(said(await ask(pathOf(randomBytes(32).toString('base64url')))), notFound);
  for (const path of [
    `/api/download/${a1}`,
    `/api/download/${a1}/`,
    '/api/download',
    pathOf('a'),
  ]) {
    assert.deepEqual(said(await ask(path)), [404, { error: 'not_found' }]);
  }
});

test('route: the ticket of another person, or under another practice, is not found and stays good [FR-P3-147, SR-P2-030]', async () => {
  const { part } = await letter(randomBytes(100));
  const { ticket } = await ticketFor(part);
  assert.deepEqual(said(await ask(pathOf(ticket), { who: 'colleague' })), notFound);
  assert.deepEqual(said(await ask(pathOf(ticket, a2))), notFound);
  // The marks of these people reach nothing of the firm.
  assert.deepEqual(said(await ask(pathOf(ticket, 'firm'))), notFound);
  assert.equal((await ask(pathOf(ticket))).status, 200);
});

test('route: three pieces of the store are sent byte for byte, under a length that is their sum [FR-P4-081, SR-P4-025]', async () => {
  // A piece of the sealed form is 1 MiB: two whole ones and a rest.
  const bytes = randomBytes(2_500_000);
  const { part } = await letter(bytes);
  const { ticket } = await ticketFor(part);
  const { status, headers, body } = await ask(pathOf(ticket));
  assert.deepEqual([status, headers['content-length']], [200, '2500000']);
  assert.equal(body.length, 2_500_000);
  assert.ok(body.equals(bytes));
  await nothingLeft();
});

test('route: a ticket, its document and its object that disagree on the bytes give 404 and no byte; the object is withheld with its event [FR-P3-147, FR-P4-081]', async () => {
  const other = createHash('sha256').update('other bytes').digest('hex');
  for (const isBefore of [true, false]) {
    const { part, object } = await letter(randomBytes(100));
    const change = (): string =>
      server.sql(name, `UPDATE files.part SET content_hash = '\\x${other}' WHERE id = '${part}'`);
    if (isBefore) change();
    const { ticket } = await ticketFor(part);
    if (!isBefore) change();
    const answer = await ask(pathOf(ticket));
    assert.deepEqual(said(answer), notFound);
    assert.equal(answer.headers['content-disposition'], undefined);
    assert.equal(stateOf(object), 'withheld');
    assert.deepEqual(actions().slice(-3), [
      ...['ticket.issued done', 'ticket.used done', 'integrity_failure done'],
    ]);
    await nothingLeft();
  }
});

const codesSaid = (): string[] => lines.map((line) => (JSON.parse(line) as { code: string }).code);

test('route: changed bytes of a document that was hidden meanwhile are withheld all the same [FR-P4-081]', async () => {
  const { part, object, location } = await letter(randomBytes(100));
  const { ticket } = await ticketFor(part);
  breakByte(location);
  beforeCall = ({ name: called }) => {
    if (called !== 'file.download.withhold') return;
    server.sql(name, `UPDATE files.part SET state = 'removed' WHERE id = '${part}'`);
  };
  assert.deepEqual(said(await ask(pathOf(ticket))), notFound);
  assert.equal(stateOf(object), 'withheld');
  assert.deepEqual(actions().slice(-1), ['integrity_failure done']);
  assert.equal(codesSaid().includes('download.not_withheld'), false);
});

test('route: an object that could not be withheld is an error in the log, and nothing of it is sent [FR-P4-081, SR-P3-025]', async () => {
  const { part, object, location } = await letter(randomBytes(100));
  const { ticket } = await ticketFor(part, 'mover');
  breakByte(location);
  beforeCall = ({ name: called }) => {
    if (called === 'file.download.withhold') server.sql(name, roleOfMoverEnds);
  };
  assert.deepEqual(said(await ask(pathOf(ticket), { who: 'mover' })), notFound);
  assert.equal(stateOf(object), 'stored');
  assert.deepEqual(actions().slice(-1), ['integrity_failure refused']);
  const line = lines
    .map((text) => JSON.parse(text) as Record<string, unknown>)
    .find(({ code }) => code === 'download.not_withheld');
  const { level, op, answer } = line ?? {};
  assert.deepEqual([level, op, answer], ['error', 'file.download', 'refused']);
  for (const secret of [ticket, part, object, folder, person.familyName]) {
    assert.equal(lines.join('').includes(secret), false, 'something was told');
  }
  await nothingLeft();
});

test('route: a withholding that finds the server busy is tried once more, and no more [FR-P4-081]', async () => {
  for (const times of [1, 2]) {
    const { part, object, location } = await letter(randomBytes(100));
    const { ticket } = await ticketFor(part);
    breakByte(location);
    [calls.length, lines.length] = [0, 0];
    let left = times;
    answerFor = ({ name: called }) =>
      called === 'file.download.withhold' && left-- > 0 ? { answer: 'busy' } : undefined;
    assert.deepEqual(said(await ask(pathOf(ticket))), notFound);
    assert.equal(calls.filter((called) => called.endsWith('.withhold')).length, 2);
    assert.equal(stateOf(object), times === 1 ? 'withheld' : 'stored');
    assert.equal(codesSaid().includes('download.not_withheld'), times === 2);
  }
});

test('route: a store that fails answers busy and withholds nothing [FR-P4-081]', async () => {
  const { part, object } = await letter(randomBytes(100));
  const { ticket } = await ticketFor(part);
  storeFails = true;
  const answer = await ask(pathOf(ticket));
  assert.deepEqual([answer.status, answer.headers['retry-after']], [503, '1']);
  assert.equal((JSON.parse(answer.body.toString()) as { answer: string }).answer, 'busy');
  assert.ok(codesSaid().includes('download.storage_unavailable'));
  assert.equal(stateOf(object), 'stored');
  await nothingLeft();
});

test('route: a changed byte in the store gives 404 and no byte; the object is withheld with its event [FR-P4-081]', async () => {
  // The change is in the last piece, the second: the one before it was read as right.
  const { part, object, location } = await letter(randomBytes(1_300_000));
  const { ticket } = await ticketFor(part);
  breakByte(location);
  const answer = await ask(pathOf(ticket));
  assert.deepEqual(said(answer), notFound);
  assert.equal(answer.headers['content-disposition'], undefined);
  assert.notEqual(answer.headers['content-length'], '1300000');
  assert.equal(stateOf(object), 'withheld');
  assert.deepEqual(actions(), ['ticket.issued done', 'ticket.used done', 'integrity_failure done']);
  await nothingLeft();
});

test('route: nothing is sent when its event cannot be written or the right went meanwhile [FR-P4-021, FR-P3-148]', async () => {
  const { part } = await letter(randomBytes(100));
  const { ticket } = await ticketFor(part, 'mover');
  beforeCall = ({ name: called }) => {
    if (called === 'file.download.send') server.sql(name, roleOfMoverEnds);
  };
  const answer = await ask(pathOf(ticket), { who: 'mover' });
  assert.deepEqual(said(answer), [403, { answer: 'refused', words: 'You cannot do this.' }]);
  assert.equal(answer.headers['content-disposition'], undefined);
  assert.deepEqual(actions(), [
    'ticket.issued done',
    'ticket.used done',
    'file.downloaded refused',
  ]);
  await nothingLeft();
});

test('route: from outside the United States nothing is downloaded [FR-P2-076]', async () => {
  const { part } = await letter(randomBytes(100));
  const { ticket } = await ticketFor(part);
  for (place of ['abroad', 'unknown'] as const) {
    assert.deepEqual(said(await ask(pathOf(ticket))), notFound);
  }
  assert.deepEqual(events().at(-1)?.detail, { outcome: 'refused', cause: 'location' });
  place = 'us';
  assert.equal((await ask(pathOf(ticket))).status, 200);
});

test('route: without a token nobody is asked anything, and only GET is taken [ADR-040]', async () => {
  const path = pathOf(randomBytes(32).toString('base64url'));
  const signedOut = [401, { answer: 'signed_out', words: 'You are not signed in.' }];
  assert.deepEqual(said(await ask(path, { who: null })), signedOut);
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const { status, headers } = await ask(path, { method });
    assert.deepEqual([status, headers.allow], [405, 'GET']);
  }
  assert.equal((await ask(path, { method: 'HEAD' })).status, 405);
  assert.deepEqual(calls, []);
});

test('route: what the download tells of itself is reached by no call over HTTP [ADR-040]', async () => {
  const { part, object } = await letter(randomBytes(100));
  const send = { practice: a1, part, reference: '0123abcd', hash_short: '89abcdef', size: 1 };
  for (const [operation, body] of [
    ['send', send],
    ['withhold', { practice: a1, part }],
  ] as const) {
    const path = `/api/op/file.download.${operation}`;
    assert.deepEqual(said(await ask(path, { method: 'POST', body })), notFound);
  }
  assert.deepEqual(events(), []);
  assert.equal(stateOf(object), 'stored');
  // The use of a ticket is an operation like any other, and its answer holds no byte.
  const bytes = randomBytes(100);
  const { ticket } = await ticketFor((await letter(bytes)).part);
  const answer = await ask('/api/op/file.download.take', {
    ...{ method: 'POST', body: { practice: a1, ticket } },
  });
  const { output } = JSON.parse(answer.body.toString()) as { output: Record<string, unknown> };
  assert.deepEqual([output.outcome, output.bytes], ['taken', {}]);
  assert.equal(answer.body.includes(bytes.toString('base64').slice(0, 20)), false);
  assert.deepEqual(actions(), ['ticket.issued done', 'ticket.used done']);
});

test('route: the line of a request holds neither its address nor the ticket nor the given name [SR-P3-025, SR-P4-028]', async () => {
  const { part, location } = await letter(randomBytes(100));
  const { ticket } = await ticketFor(part);
  const good = await ask(pathOf(ticket));
  const used = await ask(pathOf(ticket));
  const second = await ticketFor(part);
  breakByte(location);
  const broken = await ask(pathOf(second.ticket));
  const done = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter(({ code, op }) => code === 'request.done' && op === 'file.download');
  assert.deepEqual(
    done.map(({ status }) => status),
    [200, 404, 404],
  );
  for (const line of done) {
    assert.deepEqual(Object.keys(line).sort(), [
      ...['build', 'code', 'level', 'ms', 'op', 'request', 'service', 'status', 'time'],
    ]);
  }
  const all = [
    ...lines,
    JSON.stringify([good, used, broken].map(({ headers }) => headers)),
    used.body.toString(),
    broken.body.toString(),
  ].join('\n');
  const digest = (of: string): string =>
    createHash('sha256').update(Buffer.from(of, 'base64url')).digest('hex');
  for (const secret of [
    ...[ticket, second.ticket, digest(ticket), digest(second.ticket)],
    ...[person.familyName, person.givenName, 'EOB', '/api/download', folder],
  ]) {
    assert.equal(all.includes(secret), false, 'something was told');
  }
});

test('route: a directory that takes no file answers busy, says so in the log, and the ticket is used up [FR-P4-081]', async () => {
  const gone = join(folder, 'gone');
  const other = appWith(gone);
  const { part } = await letter(randomBytes(100));
  const { ticket } = await ticketFor(part);
  const answer = await other.inject({
    ...{ method: 'GET', url: pathOf(ticket), headers: { 'x-sample-token': tokenOf('worker') } },
  });
  await other.close();
  assert.equal(answer.statusCode, 503);
  assert.equal(answer.headers['retry-after'], '1');
  assert.equal(answer.json<{ answer: string }>().answer, 'busy');
  const codes = lines.map((line) => (JSON.parse(line) as { code: string }).code);
  assert.ok(codes.includes('download.storage_unavailable'));
  assert.equal(lines.join('').includes(folder), false);
  assert.deepEqual(actions(), ['ticket.issued done', 'ticket.used done']);
  assert.deepEqual(said(await ask(pathOf(ticket))), notFound);
});

test('route: bytes that the store has lost are an error of ours, and nothing is left behind [FR-P4-081]', async () => {
  const { part, object, location } = await letter(randomBytes(100));
  const { ticket } = await ticketFor(part);
  await store.delete(location);
  const { status, headers } = await ask(pathOf(ticket));
  assert.deepEqual([status, headers['content-disposition']], [500, undefined]);
  assert.equal(stateOf(object), 'stored');
  await nothingLeft();
});

test('route: without a directory for it there is no download [LD-F-15]', async () => {
  const other = appWith(null);
  const answer = await other.inject({
    ...{ method: 'GET', url: pathOf(randomBytes(32).toString('base64url')) },
    headers: { 'x-sample-token': tokenOf('worker') },
  });
  await other.close();
  assert.deepEqual([answer.statusCode, answer.json()], [404, { error: 'not_found' }]);
});

test('route: the clear bytes on the disk are for nobody else and have no name while they are sent [FR-P4-081]', async () => {
  const { part } = await letter(randomBytes(100_000));
  const { ticket } = await ticketFor(part);
  let seen: string[] = ['nothing was looked at'];
  let modes: number[] = [];
  beforeCall = ({ name: called }) => {
    if (called !== 'file.download.send') return;
    seen = readdirSync(downloads);
    // Of the open file, which has had these rights since it was made.
    if (process.platform === 'linux') {
      modes = heldOpen().map(({ descriptor }) => fstatSync(descriptor).mode & 0o777);
    }
  };
  assert.equal((await ask(pathOf(ticket))).status, 200);
  assert.deepEqual(seen, []);
  if (process.platform === 'linux') assert.deepEqual(modes, [0o600]);
});

test('route: a reader that goes away in the middle leaves no file open [FR-P4-081]', async () => {
  // More than the buffers of a socket hold, so that the rest waits in the server.
  const { part } = await letter(randomBytes(20_000_000));
  const { ticket } = await ticketFor(part);
  await new Promise<void>((resolve, reject) => {
    const headers = { 'x-sample-token': tokenOf('worker') };
    const asked = request({ host: '127.0.0.1', port, path: pathOf(ticket), headers }, (answer) => {
      answer.on('error', () => undefined);
      answer.once('data', () => {
        answer.pause();
        if (process.platform === 'linux' && heldOpen().length !== 1) {
          reject(new Error('the file was not being sent'));
        }
        asked.destroy();
        resolve();
      });
    });
    asked.on('error', () => undefined);
    asked.end();
  });
  await nothingLeft();
});
