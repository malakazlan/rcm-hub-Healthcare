import assert from 'node:assert/strict';
import crypto, { createSecretKey, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer as createPlainServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { createServer, type TlsOptions, type TLSSocket } from 'node:tls';
import { inspect } from 'node:util';
import { openKeyClient, type KeyClient, type KeyClientOptions } from '@rcm/key-client';
import { hashOf, purpose } from '@rcm/keyed-hash';
import type { KeyStore } from '@rcm/key-store';
import { createLogger, createRecorder } from '@rcm/logger';
import { protectText, revealText, type Place } from '@rcm/protected-field';
import { startServer } from '@rcm/test-db';
import { keyDoor, type Door } from './door.ts';
import type { Grant } from './identities.ts';
import type { Response } from './service.ts';
import {
  a1,
  a2,
  b1,
  benchOf,
  everything,
  firmA,
  firmB,
  formsOf,
  nowhere,
  person,
  serviceOver,
  uuid,
  type Bench,
  type Line,
} from './test-support/bench.ts';
import { workshop, type Pair } from './test-support/certificates.ts';
import { until } from './test-support/run-program.ts';

// The computer of a developer may have it, for its own network. The client refuses it.
delete process.env.NODE_EXTRA_CA_CERTS;

const minute = 60_000;
const hour = 60 * minute;

const later = globalThis.setTimeout;
const cleared = globalThis.clearTimeout;
/** The limits of a call that still runs: what each does, and when. */
const limits = new Map<unknown, { at: number; end: () => void }>();
let passed = 0;
/**
 * The two limits of the client, for a connection and for a call, pass only when a test says so:
 * otherwise each call here would have to be faster than they are, on any machine. A call that
 * nothing ends is over after a minute, so that a mistake fails and does not hang.
 */
globalThis.setTimeout = ((run: () => void, ms?: number, ...more: []) => {
  if (ms !== 1000 && ms !== 2000) return later(run, ms, ...more);
  const timer = later(run, minute);
  limits.set(timer, { at: passed + ms, end: run });
  return timer;
}) as typeof setTimeout;
globalThis.clearTimeout = (timer) => {
  limits.delete(timer);
  cleared(timer);
};
/** Has so many milliseconds pass for the client. */
function pass(ms: number): void {
  passed += ms;
  for (const [timer, { at, end }] of limits) {
    if (at > passed) continue;
    clearTimeout(timer as NodeJS.Timeout);
    end();
  }
}
/** Nothing of this process runs for longer than either limit. */
const standStill = (): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100);
};
/** What a call gives that has to end though none of its limits passes. */
async function atOnce<Answer>(call: Promise<Answer>): Promise<Answer> {
  let isOver = false;
  const end = (): void => {
    isOver = true;
  };
  call.then(end, end);
  await until('the end of the call', () => isOver);
  return call;
}
const grant = everything.tester ?? assert.fail();
const mayAll: Record<string, Grant> = { api: grant };

const server = startServer();
const shop = workshop();
const authority = shop.authority();
const own = authority.issue('/CN=localhost');
const api = authority.issue('/CN=id.api');
let bench: Bench;
before(async () => {
  bench = await benchOf(server);
  assert.ok((await bench.store.createPlatform()).ok);
  for (const [firm, practice] of [
    [firmA, a1],
    [firmB, b1],
  ] as const) {
    assert.ok((await bench.store.createFirm(firm)).ok);
    assert.ok((await bench.store.createPractice(firm, practice)).ok);
  }
});

/** Every key that a door of this file gave out, and all that its clients said or threw. */
const given: Buffer[] = [];
const said: string[] = [];
after(async () => {
  shop.remove();
  await bench.end();
  server.stop();
});

const filesOf = (
  pair: Pair,
  ca: string,
  name = randomBytes(4).toString('hex'),
): Pick<KeyClientOptions, 'certificate' | 'key' | 'authority'> => ({
  certificate: shop.write(`${name}.crt`, pair.cert),
  key: shop.write(`${name}.key`, pair.key),
  authority: shop.write(`${name}-authority.crt`, ca),
});
const files = filesOf(api, authority.cert);

interface Opened {
  client: KeyClient;
  clock: { now: number };
  /** The lines of its log, without what every line has. */
  lines: () => Line[];
}
function opened(t: TestContext, port: number, more: Partial<KeyClientOptions> = {}): Opened {
  const clock = { now: 0 };
  let text = '';
  const { warn } = createLogger({ service: 'server', build: 'dev' }, (line) => {
    text += line;
    said.push(line);
  });
  const client = openKeyClient({
    ...{ address: `127.0.0.1:${String(port)}`, serverName: 'localhost', ...files },
    ...{ clock: () => clock.now, told: warn, ...more },
  });
  t.after(client.close);
  return {
    client,
    clock,
    lines: () =>
      text
        .split('\n')
        .slice(0, -1)
        .map((line) => {
          const { time, service, build, level, ...rest } = JSON.parse(line) as Line;
          assert.ok(time !== undefined && service === 'server' && build === 'dev');
          assert.equal(level, 'warn');
          return rest;
        }),
  };
}

interface RealDoor {
  port: number;
  /** Every request that reached the service. */
  asked: Line[];
  /** How many of them ran at the same moment. */
  most: () => number;
  /** Ends the door, and opens another at its port when it is given who may ask. */
  stop: () => Promise<void>;
  start: (identities?: Record<string, Grant>, store?: KeyStore) => Promise<void>;
}
/** The door, the service and the database of the keys. */
async function realDoor(t: TestContext): Promise<RealDoor> {
  const asked: Line[] = [];
  let [running, most] = [0, 0];
  let door: Door | undefined;
  let port = 0;
  const start = async (identities = mayAll, store = bench.store): Promise<void> => {
    const { service } = serviceOver(store, { identities });
    door = keyDoor({
      files: {
        certificate: Buffer.from(own.cert),
        key: Buffer.from(own.key),
        authority: Buffer.from(authority.cert),
      },
      identities,
      service: {
        async serve(identity, request) {
          asked.push(request as Line);
          running += 1;
          most = Math.max(most, running);
          const answer = await service.serve(identity, request);
          running -= 1;
          keep(answer);
          return answer;
        },
      },
      log: createRecorder({ service: 'keys', build: 'dev' }, () => undefined),
    });
    port = await door.listen(port, '127.0.0.1');
  };
  await start();
  t.after(() => door?.stop(0));
  return { port, asked, most: () => most, start, stop: async () => door?.stop(0) };
}
function keep(answer: Response): void {
  if (!answer.ok) return;
  const all = [answer.data, answer.hash].flatMap((one) => one?.keys.map(({ key }) => key) ?? []);
  for (const key of [...all, ...(answer.key ? [answer.key] : [])]) given.push(Buffer.from(key));
}

interface StandIn {
  port: number;
  requests: string[];
  open: Set<Socket>;
  /** How many connections there were in all. */
  all: () => number;
}
/** Stands in an answer where the door says the name of the request that it answers. */
const anyId = '~'.repeat(22);
const idIn = (request: string): string => /"id":"([^"]+)"/.exec(request)?.[1] ?? anyId;

/** A door that says what a test has it say, with a certificate of ours or another. */
async function standIn(
  t: TestContext,
  reply: (request: string, socket: TLSSocket) => string | undefined,
  pair: Pair = own,
  options: TlsOptions = {},
  /** Done before a word of the request is read. */
  greet: (socket: TLSSocket) => void = () => undefined,
): Promise<StandIn> {
  const requests: string[] = [];
  const open = new Set<Socket>();
  let all = 0;
  const door = createServer({
    ...{ cert: pair.cert, key: pair.key, ca: authority.cert },
    ...{ requestCert: true, rejectUnauthorized: true, ...options },
  });
  door.on('connection', (socket: Socket) => {
    open.add(socket);
    all += 1;
    socket.once('close', () => open.delete(socket));
  });
  door.on('secureConnection', (socket) => {
    let text = '';
    /** That of the last request; before the first nobody knows one. */
    let id = anyId;
    const write = socket.write.bind(socket) as (...given: unknown[]) => boolean;
    socket.write = (chunk: unknown, ...more: unknown[]) =>
      write(typeof chunk === 'string' ? chunk.replaceAll(anyId, id) : chunk, ...more);
    socket.on('error', () => undefined);
    greet(socket);
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString();
      const [head = '', body = ''] = text.split('\r\n\r\n');
      const length = Number(/content-length: (\d+)/i.exec(head)?.[1]);
      if (!text.includes('\r\n\r\n') || body.length < length) return;
      requests.push(text);
      const asked = text;
      text = '';
      id = idIn(asked);
      const answer = reply(asked, socket);
      if (answer !== undefined) socket.write(answer);
    });
  });
  door.listen(0, '127.0.0.1');
  await once(door, 'listening');
  t.after(() => {
    door.close();
    for (const socket of open) socket.destroy();
  });
  const { port } = door.address() as AddressInfo;
  return { port, requests, open, all: () => all };
}
const headOf = (length: number | string, ...more: string[]): string =>
  ['HTTP/1.1 200 OK', `Content-Length: ${String(length)}`, ...more, '', ''].join('\r\n');
const nameOn = (value: object): string => JSON.stringify({ ...value, id: anyId });
const whole = (body: string): string => headOf(body.length) + body;
const saying = (value: object): string => whole(nameOn(value));
/** The keys of a firm as a door says them. */
const newKey = (): string => {
  const key = randomBytes(32);
  given.push(key);
  return key.toString('base64');
};
const leaf = (newest = 1): object => ({
  newest,
  keys: Array.from({ length: newest }, (_, at) => ({ version: at + 1, key: newKey() })),
});
const goodLeaf = (): string => saying({ ok: true, data: leaf(), hash: leaf() });

const no = (reason: string): object => ({ ok: false, reason });
const unavailable = no('unavailable');
const why = { actor: { user: person }, reason: 'write' } as const;
const fileOf = (tail: string) => ({
  firm: firmA,
  practice: a1,
  objectToken: uuid(tail),
  ...why,
});

test('key client: the keys it fetches open what the store protected, and hash as the store does [ADR-021]', async (t) => {
  const door = await realDoor(t);
  const { client, lines } = opened(t, door.port);
  const stored = await bench.store.leafKeys(firmA);
  assert.ok(stored.ok);
  const place: Place = { table: 'sample', column: 'note', firm: firmA, row: uuid('1') };
  const sealed = protectText(stored.data.keys, stored.data.newest, place, 'an invented text');
  const data = await client.dataKeys(firmA);
  assert.ok(data.ok);
  assert.equal(data.newest, 1);
  assert.equal(revealText(data.keyOf, place, sealed), 'an invented text');

  const hash = await client.hashKeys(firmA);
  assert.ok(hash.ok);
  const content = purpose('file_content');
  const values = { sha256: randomBytes(32) };
  assert.deepEqual(hashOf(content, hash.keyOf, values), hashOf(content, stored.hash.keys, values));
  const both = await client.leafKeys(firmA);
  assert.ok(both.ok);
  assert.ok(both.data.keyOf(1)?.equals(data.keyOf(1) ?? assert.fail()));
  assert.ok(both.hash.keyOf(1)?.equals(hash.keyOf(1) ?? assert.fail()));
  assert.ok(!both.hash.keyOf(1)?.equals(data.keyOf(1) ?? assert.fail()));
  // One fetch for all of it.
  assert.deepEqual(door.asked, [{ operation: 'leaf.fetch', firm: firmA }]);
  assert.deepEqual(await client.leafKeys(nowhere), no('not_found'));
  assert.deepEqual(lines(), []);
});

test('key client: an object opens with its own reference and with no other [ADR-021]', async (t) => {
  const door = await realDoor(t);
  const { client } = opened(t, door.port);
  const made = await client.newKey(fileOf('71'));
  assert.ok(made.ok);
  const { reference } = made;
  const again = await client.openKey({ ...fileOf('71'), reason: 'read', reference });
  assert.ok(again.ok);
  assert.ok(again.key.equals(made.key));
  assert.deepEqual(await client.newKey(fileOf('71')), { ...no('exists'), reference });
  const others = await client.newKey({ ...fileOf('72'), firm: firmB, practice: b1 });
  assert.ok(others.ok);
  assert.deepEqual(
    await client.openKey({ ...fileOf('71'), reference: others.reference }),
    no('not_found'),
  );
  const ofFirm = await client.newKey({
    ...fileOf('73'),
    practice: null,
    actor: { job: uuid('9') },
  });
  assert.ok(ofFirm.ok);
  // It says itself for which part of the product it asks, and holds no key of an object.
  const component = 'file_service';
  assert.deepEqual(door.asked[0], { operation: 'object.new', ...fileOf('71'), component });
  assert.equal(door.asked.length, 6);
  assert.deepEqual(await client.createFirm(uuid('c')), { ok: true });
  assert.deepEqual(await client.createFirm(uuid('c')), no('exists'));
  assert.deepEqual(await client.createPractice(firmA, a2), { ok: true });
});

test('key client: 40 calls at once share 16 connections and are all answered [ADR-021]', async (t) => {
  const door = await realDoor(t);
  const firms = Array.from({ length: 40 }, (_, at) => uuid(`5${String(at).padStart(3, '0')}`));
  const { client } = opened(t, door.port);
  const made = await Promise.all(firms.map((firm) => client.createFirm(firm)));
  assert.ok(made.every(({ ok }) => ok));
  assert.ok(door.most() > 1 && door.most() <= 16, String(door.most()));

  const held: TLSSocket[] = [];
  const holding = await standIn(t, (_request, socket) => {
    held.push(socket);
    return undefined;
  });
  const waiting = opened(t, holding.port).client;
  const asked = firms.map((firm) => waiting.createFirm(firm));
  // None is answered before all that can be in hand are there. One more would have begun its
  // connection with them. Each call has a new one.
  for (const count of [16, 32, 40]) {
    await until(`${String(count)} calls`, () => holding.requests.length >= count);
    assert.deepEqual([holding.requests.length, holding.all()], [count, count]);
    for (const socket of held.splice(0)) socket.write(saying({ ok: true }));
  }
  assert.ok((await Promise.all(asked)).every(({ ok }) => ok));
});

test('key client: 64 wait for a connection, and the next is told at once [ADR-021]', async (t) => {
  const held: TLSSocket[] = [];
  const door = await standIn(t, (_request, socket) => {
    held.push(socket);
    return undefined;
  });
  const { client, lines } = opened(t, door.port);
  const firms = Array.from({ length: 80 }, (_, at) => uuid(String(at)));
  const asked = firms.map((firm) => client.createFirm(firm));
  assert.deepEqual(await atOnce(client.createFirm(firmA)), unavailable);
  assert.deepEqual(lines(), [
    { code: 'key_client.silent', op: 'firm.create', firm: firmA, why: 'busy' },
  ]);
  await until('16 calls', () => held.length === 16);
  assert.equal(door.open.size, 16);
  // The machine may be as slow as it likes.
  standStill();
  for (let at = 0; at < 80; at += 1) {
    await until('the next call', () => held.length > at);
    held[at]?.write(saying({ ok: true }));
  }
  assert.ok((await Promise.all(asked)).every(({ ok }) => ok));
  assert.equal(door.all(), 80);
});

test('key client: a call ends after 2 seconds, however slowly the door speaks [ADR-021, NFR-PERF-05]', async (t) => {
  /** The calls go on until the last millisecond of a limit has passed, and end with it. */
  const endsAfter = async (ms: number, calls: Promise<unknown>[]): Promise<void> => {
    let ended = 0;
    for (const call of calls) void call.then(() => (ended += 1));
    pass(ms - 1);
    await pause(20);
    assert.equal(ended, 0);
    pass(1);
    for (const call of calls) assert.deepEqual(await atOnce(call), unavailable);
  };
  const line = { code: 'key_client.silent', op: 'firm.create', firm: firmA, why: 'late' };
  const silent = await standIn(t, () => undefined);
  const { client, lines } = opened(t, silent.port);
  const asked = client.createFirm(firmA);
  await until('the request', () => silent.requests.length === 1);
  await endsAfter(2000, [asked]);
  assert.deepEqual(lines(), [line]);
  await until('the end of the connection', () => silent.open.size === 0);

  let spoken = 0;
  const trickling = await standIn(t, (_request, socket) => {
    const text = saying({ ok: true });
    const timer = setInterval(() => {
      socket.write(text[spoken] ?? '');
      spoken += 1;
    }, 100);
    socket.once('close', () => {
      clearInterval(timer);
    });
    return undefined;
  });
  const slow = opened(t, trickling.port);
  const heard = slow.client.createFirm(firmA);
  await until('a word', () => spoken >= 2);
  // No word that comes gives it more time.
  pass(1500);
  await until('more words', () => spoken >= 5);
  await endsAfter(500, [heard]);
  assert.deepEqual(slow.lines(), [line]);
  await until('the end of the connection', () => trickling.open.size === 0);

  // The wait for a connection is part of the 2 seconds.
  const calls = Array.from({ length: 20 }, () => client.createFirm(firmA));
  await until('16 calls', () => silent.requests.length === 17);
  await endsAfter(2000, calls);
  assert.equal(silent.requests.length, 17);

  // One that takes the connection and says no word of a handshake.
  const mute = createPlainServer().listen(0, '127.0.0.1');
  const taken = new Set<Socket>();
  mute.on('connection', (socket) => {
    taken.add(socket);
    socket.on('error', () => undefined).once('close', () => taken.delete(socket));
    socket.resume();
  });
  await once(mute, 'listening');
  t.after(() => mute.close());
  const early = opened(t, (mute.address() as AddressInfo).port);
  const begun = early.client.createFirm(firmA);
  await until('the connection', () => taken.size === 1);
  await endsAfter(1000, [begun]);
  assert.deepEqual(early.lines(), [line]);
  await until('the end of the connection', () => taken.size === 0);
});

test('key client: only what has no effect is asked again, once, when the connection was gone [ADR-021]', async (t) => {
  /** Closes every other connection without an answer. */
  const door = await standIn(t, (_request, socket) =>
    door.requests.length % 2 === 1 ? void socket.destroy() : goodLeaf(),
  );
  const { client, lines } = opened(t, door.port);
  assert.ok((await client.leafKeys(firmA)).ok);
  assert.ok((await client.leafKeys(firmB)).ok);
  assert.deepEqual([door.requests.length, door.all()], [4, 4]);
  const [first = '', again = ''] = door.requests;
  assert.notEqual(idIn(first), idIn(again));
  assert.equal(first.replace(idIn(first), idIn(again)), again);
  assert.deepEqual(lines(), []);

  const closing = await standIn(t, (_request, socket) => void socket.destroy());
  const named = fileOf('71');
  const wire = opened(t, closing.port);
  const calls: [times: number, call: () => Promise<unknown>][] = [
    [2, () => wire.client.leafKeys(firmA)],
    [2, () => wire.client.openKey({ ...named, reference: uuid('1') })],
    [1, () => wire.client.newKey(named)],
    [1, () => wire.client.createFirm(firmA)],
    [1, () => wire.client.createPractice(firmA, a1)],
  ];
  for (const [times, call] of calls) {
    const from = closing.requests.length;
    assert.deepEqual(await call(), unavailable);
    assert.equal(closing.requests.length - from, times);
  }

  // One byte of an answer came: it is not asked again.
  const breaking = await standIn(t, (_request, socket) => {
    socket.write('H', () => socket.destroy());
    return undefined;
  });
  assert.deepEqual(await opened(t, breaking.port).client.leafKeys(firmA), unavailable);
  assert.equal(breaking.requests.length, 1);
  // Nobody listens there: there was no connection that could be gone.
  const refused = opened(t, 1);
  assert.deepEqual(await refused.client.leafKeys(firmA), unavailable);
  assert.deepEqual(refused.lines(), [
    { code: 'key_client.silent', op: 'leaf.fetch', firm: firmA, why: 'ECONNREFUSED' },
  ]);
});

test('key client: through an outage the keys stay 2 hours, and a client that starts in it has none [ADR-021]', async (t) => {
  const door = await realDoor(t);
  const { client, clock, lines } = opened(t, door.port);
  const before = await client.dataKeys(firmA);
  assert.ok(before.ok);
  await door.stop();
  const line = { code: 'key_client.silent', op: 'leaf.fetch', firm: firmA, why: 'ECONNREFUSED' };
  for (const [index, at] of [10 * minute, 100 * minute, 2 * hour].entries()) {
    clock.now = at;
    const held = await client.dataKeys(firmA);
    assert.ok(held.ok);
    assert.ok(held.keyOf(1)?.equals(before.keyOf(1) ?? assert.fail()));
    // Its refresh fails behind it.
    await until('the line', () => lines().length === index + 1);
    assert.deepEqual(lines().at(-1), line);
  }
  assert.deepEqual(await opened(t, door.port).client.dataKeys(firmA), unavailable);
  clock.now = 2 * hour + 1000;
  assert.deepEqual(await client.dataKeys(firmA), unavailable);
  await door.start();
  assert.ok((await client.dataKeys(firmA)).ok);
});

test('key client: when its identity goes off the table, the next refresh empties it [ADR-021]', async (t) => {
  // It may do less, which the service says; or it is not there, which the door says by itself.
  for (const table of [{ api: { operations: ['firm.create'], leaf: [] } }, {}] satisfies Record<
    string,
    Grant
  >[]) {
    const door = await realDoor(t);
    const { client, clock, lines } = opened(t, door.port);
    assert.ok((await client.leafKeys(firmA)).ok);
    await door.stop();
    await door.start(table);
    clock.now = 5 * minute;
    // The refresh is behind this answer, which is the last with keys.
    assert.ok((await client.leafKeys(firmA)).ok);
    await until('the keys are gone', async () => !(await client.leafKeys(firmA)).ok);
    assert.deepEqual(await client.leafKeys(firmA), no('not_allowed'));
    assert.deepEqual(lines(), []);
    // And no silence after it brings the keys back.
    await door.stop();
    assert.deepEqual(await client.leafKeys(firmA), unavailable);
  }
});

test('key client: a version that was made at the store is known after a refresh, or when it is asked for [ADR-021]', async (t) => {
  const firm = uuid('d');
  assert.ok((await bench.store.createFirm(firm)).ok);
  const door = await realDoor(t);
  const { client, clock } = opened(t, door.port);
  const first = await client.dataKeys(firm);
  assert.ok(first.ok);
  // A store that says one version more, as after a rotation.
  const second = randomBytes(32);
  given.push(second);
  const rotated: KeyStore = {
    ...bench.store,
    async leafKeys(asked) {
      const found = await bench.store.leafKeys(asked);
      if (!found.ok) return found;
      const { keys } = found.data;
      const data = {
        newest: 2,
        keys: (version: number) => (version === 2 ? createSecretKey(second) : keys(version)),
      };
      return { ...found, data };
    },
  };
  await door.stop();
  await door.start(mayAll, rotated);
  assert.equal(first.keyOf(2), undefined);
  // That look fetched it, for the next who asks.
  await until('the fetch', () => door.asked.length === 2);
  await pause(100);
  const next = await client.dataKeys(firm, 2);
  assert.ok(next.ok);
  assert.equal(next.newest, 2);
  assert.ok(next.keyOf(2) !== undefined && next.keyOf(1) !== undefined);
  assert.equal(door.asked.length, 2);
  // One that is nowhere: a fetch, and none within 10 seconds of the last.
  clock.now = 9_999;
  await client.dataKeys(firm, 3);
  assert.equal(door.asked.length, 2);
  clock.now = 10_000;
  const third = await client.dataKeys(firm, 3);
  assert.ok(third.ok);
  assert.equal(third.keyOf(3), undefined);
  assert.equal(door.asked.length, 3);
  clock.now = 5 * minute + 9_999;
  await client.dataKeys(firm);
  assert.equal(door.asked.length, 3);
  clock.now += 1;
  await client.dataKeys(firm);
  await until('the refresh', () => door.asked.length === 4);
});

test('key client: 50 who ask at once for one firm make one request, and two clients share nothing [ADR-021]', async (t) => {
  const door = await realDoor(t);
  const { client } = opened(t, door.port);
  const answers = await Promise.all(Array.from({ length: 50 }, () => client.leafKeys(firmA)));
  assert.ok(answers.every(({ ok }) => ok));
  assert.equal(door.asked.length, 1);
  await opened(t, door.port).client.leafKeys(firmA);
  assert.equal(door.asked.length, 2);
});

test('key client: no key stands in the bytes, the values or the lines of a call that ended [NFR-KEY-09]', async (t) => {
  const door = await realDoor(t);
  const { client } = opened(t, door.port);
  const alloc = t.mock.method(Buffer, 'alloc');
  const from = given.length;
  // The names that others imported from the module follow the mock only so.
  const readFile = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  const answers: unknown[] = [
    await client.leafKeys(firmA),
    await client.newKey(fileOf('75')),
    await client.newKey(fileOf('75')),
  ];
  // The buffer of each connection, which had all of it, and the decoded keys.
  const buffers = alloc.mock.calls.flatMap(({ result }) => result ?? []);
  alloc.mock.restore();
  readFile.mock.restore();
  syncBuiltinESMExports();
  // The key of its certificate, which the runtime has a copy of.
  const read = readFile.mock.calls.filter(({ arguments: [path] }) => path === files.key);
  assert.equal(read.length, 3);
  for (const { result } of read) assert.ok((result as Buffer).every((byte) => byte === 0));
  for (const [length, count] of [
    [4096 + 8192, 3],
    [32, 3],
  ]) {
    const own = buffers.filter((bytes) => bytes.length === length);
    assert.ok(own.length >= Number(count), String(own.length));
    for (const bytes of own) assert.ok(bytes.every((byte) => byte === 0));
  }
  assert.equal(given.length - from, 3);
  for (const answer of answers) {
    const text = inspect(answer, { depth: 9, showHidden: true }) + JSON.stringify(answer);
    for (const form of given.flatMap(formsOf)) assert.ok(!text.includes(form));
  }
});

test('key client: a door that says more than it was asked gives nobody the keys of another firm [ADR-021]', async (t) => {
  /** The keys of each firm, by which an answer names it. */
  const keys = new Map<string, Buffer>();
  const keysOf = (firm: string): string => {
    const key = keys.get(firm) ?? randomBytes(32);
    if (!keys.has(firm)) given.push(key);
    keys.set(firm, key);
    const half = { newest: 1, keys: [{ version: 1, key: key.toString('base64') }] };
    return saying({ ok: true, data: half, hash: half });
  };
  const firmIn = (request: string): string => /"firm":"([^"]+)"/.exec(request)?.[1] ?? '';
  const twice = (request: string, socket: TLSSocket): undefined => {
    // Two pieces, which come one after the other in the same turn.
    socket.cork();
    socket.write(keysOf(firmIn(request)));
    socket.write(keysOf(nowhere));
    socket.uncork();
  };
  const still = 'twice at once, and the machine stood still';
  const doors: [what: string, isAnswered: boolean, door: StandIn][] = [
    ['twice at once', false, await standIn(t, twice)],
    [still, false, await standIn(t, twice)],
    [
      'again 1 ms late',
      true,
      await standIn(t, (request, socket) => {
        setTimeout(() => socket.write(keysOf(nowhere)), 1);
        return keysOf(firmIn(request));
      }),
    ],
    [
      'before it was asked',
      false,
      await standIn(
        t,
        (request, socket) => {
          socket.write(keysOf(firmIn(request)));
          socket.uncork();
          return undefined;
        },
        own,
        {},
        (socket) => {
          socket.cork();
          socket.write(keysOf(nowhere));
        },
      ),
    ],
  ];
  const firms = Array.from({ length: 200 }, (_, at) => uuid(`7${String(at).padStart(3, '0')}`));
  const more = Array.from({ length: 40 }, (_, at) => uuid(`8${String(at).padStart(3, '0')}`));
  for (const [what, isAnswered, door] of doors) {
    const { client, lines } = opened(t, door.port);
    let answered = 0;
    const check = async (firm: string): Promise<void> => {
      const found = await client.leafKeys(firm);
      if (!found.ok) {
        assert.deepEqual(found, unavailable, what);
        return;
      }
      answered += 1;
      for (const half of [found.data, found.hash]) {
        assert.deepEqual(half.keyOf(1)?.export(), keys.get(firm), what);
      }
    };
    for (const firm of firms) await check(firm);
    const calls = more.map(check);
    // By then the first of them have begun their connections, and none has made one.
    if (what === still) setImmediate(standStill);
    await Promise.all(calls);
    if (isAnswered) assert.ok(answered > 0, what);
    else assert.equal(answered, 0, what);
    // The late one may already be there when a slow turn ends. Then it spoils the answer, and
    // nothing else does.
    const spoilt = lines().filter(({ code }) => code === 'key_client.defect');
    assert.equal(answered + spoilt.length, 240, what);
    // The door read the request of every call, once, over a connection of its own.
    assert.deepEqual(door.requests.map(firmIn).sort(), [...firms, ...more].sort(), what);
    assert.equal(door.all(), 240, what);
  }
});

test('key client: an answer that was sent before the request was read is of no use [LD-208]', async (t) => {
  const key = newKey();
  const half = { newest: 1, keys: [{ version: 1, key }] };
  // Whole, right in every part, and of another firm. It names a request, as every answer does.
  const answer = (): string =>
    saying({ ok: true, data: half, hash: half }).replace(
      anyId,
      randomBytes(16).toString('base64url'),
    );
  let count = 0;
  const door = await standIn(
    t,
    () => undefined,
    own,
    {},
    (socket) => {
      count += 1;
      // From at once to when the request has long been sent, and is there unread.
      setTimeout(() => socket.write(answer()), count % 6);
      socket.pause();
    },
  );
  const { client, lines } = opened(t, door.port);
  const check = async (firm: string): Promise<void> => {
    assert.deepEqual(await client.leafKeys(firm), unavailable);
  };
  for (let at = 0; at < 200; at += 1) await check(uuid(`7${String(at).padStart(3, '0')}`));
  const more = Array.from({ length: 40 }, (_, at) => uuid(`8${String(at).padStart(3, '0')}`));
  await Promise.all(more.map(check));
  assert.equal(door.all(), 240);
  // Some were refused because the request was not yet sent, and the others by their name alone.
  const codes = lines().map(({ code }) => code);
  assert.equal(codes.length, 240);
  const byName = codes.filter((code) => code === 'key_client.wrong_id').length;
  assert.ok(byName > 100, String(byName));
});

test('key client: a second try has a name of its own, and an answer to the first is not believed [LD-208]', async (t) => {
  const key = newKey();
  let isLate = true;
  const door: StandIn = await standIn(t, (_request, socket) => {
    if (door.requests.length % 2 === 1) return void socket.destroy();
    const [first = ''] = door.requests.slice(-2);
    const answer = saying({ ok: true, key });
    return isLate ? answer.replace(anyId, idIn(first)) : answer;
  });
  const { client, lines } = opened(t, door.port);
  const wanted = { ...fileOf('71'), reference: uuid('1') };
  assert.deepEqual(await client.openKey(wanted), unavailable);
  assert.equal(door.requests.length, 2);
  // The line has the firm, and neither name.
  assert.deepEqual(lines(), [{ code: 'key_client.wrong_id', op: 'object.open', firm: firmA }]);
  isLate = false;
  assert.ok((await client.openKey(wanted)).ok);
  assert.equal(new Set(door.requests.map(idIn)).size, 4);
});

test("key client: the name of a request is 16 bytes of the system's generator, and tells nothing of another [LD-208]", async (t) => {
  const door = await standIn(t, () => saying({ ok: true }));
  const clients = [opened(t, door.port).client, opened(t, door.port).client];
  const random = t.mock.method(crypto, 'randomBytes');
  // The names that others imported from the module follow the mock only so.
  syncBuiltinESMExports();
  t.after(syncBuiltinESMExports);
  for (const client of clients) {
    for (let count = 0; count < 3; count += 1) await client.createFirm(firmA);
  }
  const made = random.mock.calls.map(({ result }) =>
    (result as unknown as Buffer).toString('base64url'),
  );
  random.mock.restore();
  const ids = door.requests.map(idIn);
  assert.equal(ids.length, 6);
  assert.deepEqual(
    ids,
    made.filter((one) => ids.includes(one)),
  );
  // A counter would begin alike in both, and change little from one to the next.
  const runs = ids.map((one) => Array.from({ length: 15 }, (_, at) => one.slice(at, at + 8)));
  assert.equal(new Set(runs.flat()).size, 6 * 15);
});

test('key client: without its name an answer can only refuse, and gives no key [LD-208, ADR-021]', async (t) => {
  const key = newKey();
  const half = { newest: 1, keys: [{ version: 1, key }] };
  const [refusal, good] = [no('not_allowed'), { ok: true, data: half, hash: half }].map((value) =>
    whole(JSON.stringify(value)),
  ) as [string, string];
  const cases: [what: string, said: string[], answer: object][] = [
    ['the refusal alone', [refusal], no('not_allowed')],
    ['keys after it', [refusal, good], unavailable],
    [
      'keys with a name after it',
      [refusal, saying({ ok: true, data: half, hash: half })],
      unavailable,
    ],
    ['keys before it', [good, refusal], unavailable],
    ['keys', [good], unavailable],
    ...['not_found', 'exists', 'destroyed', 'unavailable', 'bad_request'].map(
      (reason): [string, string[], object] => [
        reason,
        [whole(JSON.stringify(no(reason)))],
        unavailable,
      ],
    ),
  ];
  let said: string[] = [];
  const door = await standIn(t, () => said.join(''));
  const { client, lines } = opened(t, door.port);
  let told = 0;
  for (const [what, words, answer] of cases) {
    said = words;
    assert.deepEqual(await client.leafKeys(firmA), answer, what);
    if (answer === unavailable) told += 1;
    assert.equal(lines().length, told, what);
  }
});

test('key client: no head of an answer holds the thread [ADR-021]', async (t) => {
  let answer = '';
  const door = await standIn(t, () => answer);
  const { client, lines } = opened(t, door.port);
  const first = 'HTTP/1.1 200 OK\r\n';
  const heads: [what: string, head: string][] = [
    ['blanks and a control byte', `${first}X:${' '.repeat(4000)}\x01`],
    ['tabs and a control byte', `${first}X:${'\t'.repeat(4000)}\x01`],
    ['blanks within a value', `${first}X: a${' '.repeat(4000)}b\x01`],
    ['blanks and tabs in turn', `${first}X:${' \t'.repeat(2000)}\x7f`],
    ['a name without an end', `${first}${'x'.repeat(4000)}`],
    ['colons', `${first}${':'.repeat(4000)}`],
    ['a long status', `HTTP/1.1 200${' '.repeat(4000)}\x01`],
    ['many lines', `${first}${'a:\r\n'.repeat(1000)}\x01`],
    ['blanks at the end of a length', `${first}Content-Length: 1${' '.repeat(4000)}1`],
  ];
  for (const [index, [what, head]] of heads.entries()) {
    answer = `${head}\r\n\r\n`;
    const before = process.cpuUsage();
    assert.deepEqual(await client.createFirm(firmA), unavailable, what);
    // The work, and not the time, in which a slow machine may do nothing.
    const { user, system } = process.cpuUsage(before);
    assert.ok(user + system < 100_000, `${what}: ${String(user + system)} us`);
    assert.equal(lines().length, index + 1, what);
    assert.equal(lines()[index]?.code, 'key_client.defect', what);
  }
});

test('key client: a call that had no files gives its place back [ADR-021]', async (t) => {
  const door = await standIn(t, () => saying({ ok: true }));
  const name = randomBytes(4).toString('hex');
  let now = 0;
  const { client, lines } = opened(t, door.port, {
    // A minute goes by whenever it looks, so that it tells of every silence.
    clock: () => (now += minute),
    certificate: join(shop.folder, `${name}.crt`),
    key: join(shop.folder, `${name}.key`),
    authority: join(shop.folder, `${name}-authority.crt`),
  });
  for (let count = 0; count < 40; count += 1) {
    assert.deepEqual(await atOnce(client.createFirm(firmA)), unavailable);
  }
  // None of them waited for a place.
  assert.deepEqual(
    lines().map(({ why }) => why),
    Array.from({ length: 40 }, () => 'files'),
  );
  filesOf(api, authority.cert, name);
  const calls = Array.from({ length: 16 }, () => client.createFirm(firmA));
  assert.ok((await Promise.all(calls)).every(({ ok }) => ok));
});

test('key client: calls that were given up while they waited leave no trace [ADR-021]', async (t) => {
  let isSilent = true;
  const door = await standIn(t, () => (isSilent ? undefined : saying({ ok: true })));
  const { client } = opened(t, door.port);
  const calls = (count: number) =>
    Promise.all(Array.from({ length: count }, () => client.createFirm(firmA)));
  const givenUp = calls(40);
  await until('16 calls', () => door.requests.length === 16);
  pass(2000);
  for (const answer of await atOnce(givenUp)) assert.deepEqual(answer, unavailable);
  isSilent = false;
  await until('the end of the connections', () => door.open.size === 0);
  assert.ok((await calls(16)).every(({ ok }) => ok));
  assert.ok((await calls(40)).every(({ ok }) => ok));
});

test('key client: what no door of ours says is no answer, and is told each time [ADR-021, NFR-KEY-09]', async (t) => {
  const key = newKey();
  const good = nameOn({ ok: true, key });
  const first = 'HTTP/1.1 200 OK\r\n';
  const length = `Content-Length: ${String(good.length)}`;
  const wrongs: [what: string, answer: string, line: object][] = [
    ['status 500', whole(good).replace('200 OK', '500 No'), { reason: 'status', status: 500 }],
    ['status 204', 'HTTP/1.1 204 No Content\r\n\r\n', { reason: 'status', status: 204 }],
    [
      'a 1xx answer',
      `HTTP/1.1 100 Continue\r\n\r\n${whole(good)}`,
      { reason: 'status', status: 100 },
    ],
    ['8,193 bytes', whole(' '.repeat(8193)), { reason: 'length' }],
    ['headers of 4,097 bytes', headOf(good.length, `X: ${'x'.repeat(4096)}`), { reason: 'head' }],
    ['headers without an end', `${first}X: ${'x'.repeat(13_000)}`, { reason: 'head' }],
    ['HTTP/1.0', whole(good).replace('1.1', '1.0'), { reason: 'head' }],
    ['a status of two digits', whole(good).replace('200', '20'), { reason: 'head' }],
    ['a status of four digits', whole(good).replace('200', '2000'), { reason: 'head' }],
    ['no HTTP', `${good}\r\n\r\n`, { reason: 'head' }],
    ['a line before it', `\r\n${whole(good)}`, { reason: 'head' }],
    ['no length', `${first}\r\n${good}`, { reason: 'length' }],
    ['two lengths', `${first}${length}\r\n${length}\r\n\r\n${good}`, { reason: 'length' }],
    [
      'a length with a sign',
      `${first}${length.replace(': ', ': +')}\r\n\r\n${good}`,
      { reason: 'length' },
    ],
    ['a length in hex', `${first}Content-Length: 0x47\r\n\r\n${good}`, { reason: 'length' }],
    ['a folded header', `${first}${length}\r\n X: 1\r\n\r\n${good}`, { reason: 'head' }],
    [
      'in chunks',
      `${first}${length}\r\nTransfer-Encoding: chunked\r\n\r\n${good}`,
      { reason: 'encoding' },
    ],
    [
      'encoded as nothing',
      `${first}transfer-encoding: identity\r\n${length}\r\n\r\n${good}`,
      { reason: 'encoding' },
    ],
    ['bytes after the body', `${whole(good)}x`, { reason: 'length' }],
    ['one member more', whole(nameOn({ ok: true, key, more: 1 })), { reason: 'body' }],
    ['a key of 43 letters', whole(nameOn({ ok: true, key: key.slice(1) })), { reason: 'body' }],
    [
      'a key of no base64',
      whole(nameOn({ ok: true, key: `!${key.slice(1)}` })),
      { reason: 'body' },
    ],
    ['two keys', whole(good.replace(',"id"', `,"key":"${key}","id"`)), { reason: 'body' }],
    ['cut short', whole(good.slice(0, -1)), { reason: 'body' }],
    ['no ok', whole(nameOn({ key })), { reason: 'body' }],
    ['the request was bad', whole(nameOn(no('bad_request'))), { reason: 'bad_request' }],
  ];
  let answer = whole(good);
  const door = await standIn(t, () => answer);
  const { client, lines } = opened(t, door.port);
  const named = { ...fileOf('71'), reference: uuid('1') };
  assert.ok((await client.openKey(named)).ok);
  for (const [index, [what, wrong, line]] of wrongs.entries()) {
    answer = wrong;
    assert.deepEqual(await client.openKey(named), unavailable, what);
    assert.deepEqual(
      lines().slice(index),
      [{ code: 'key_client.defect', op: 'object.open', firm: firmA, ...line }],
      what,
    );
    await until(`the end of the connection: ${what}`, () => door.open.size === 0);
    // Asked once.
    assert.equal(door.requests.length, 2 * index + 2, what);
    answer = whole(good);
    assert.ok((await client.openKey(named)).ok, what);
  }
  // The words of the head may stand in any case.
  answer = `HTTP/1.1 200\r\ncontent-length:${String(good.length)} \r\n\r\n${good}`;
  assert.ok((await client.openKey(named)).ok);
});

test('key client: the head of a request holds nothing that a caller gave [ADR-021]', async (t) => {
  const door = await standIn(t, () => saying({ ok: true }));
  await opened(t, door.port).client.createPractice(firmA, a1);
  const asked = { operation: 'practice.create', firm: firmA, practice: a1 };
  const id = idIn(door.requests[0] ?? '');
  assert.match(id, /^[A-Za-z0-9_-]{22}$/);
  const body = JSON.stringify({ ...asked, id });
  assert.deepEqual(door.requests, [
    'POST /v1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\n' +
      `Content-Length: ${String(body.length)}\r\n\r\n${body}`,
  ]);
});

test('key client: it believes one authority and one name, and shows a certificate that holds [ADR-021]', async (t) => {
  const strange = shop.authority();
  const [ended, foreign] = [
    authority.issue('/CN=localhost', { from: -2, until: -1 }),
    strange.issue('/CN=localhost'),
  ];
  const doorOf = (pair: Pair): Promise<StandIn> => standIn(t, () => saying({ ok: true }), pair);
  const good = await doorOf(own);
  const old = await standIn(t, () => saying({ ok: true }), own, { maxVersion: 'TLSv1.2' });
  const cases: [what: string, door: StandIn, why: string, more?: Partial<KeyClientOptions>][] = [
    ['another authority', await doorOf(foreign), 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
    ['ended', await doorOf(ended), 'CERT_HAS_EXPIRED'],
    ['TLS 1.2', old, 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION'],
    ['another name', good, 'ERR_TLS_CERT_ALTNAME_INVALID', { serverName: 'other' }],
    ['a file that is no key', good, 'files', { key: shop.write('none.key', 'none') }],
    [
      'no authority at all',
      good,
      'SELF_SIGNED_CERT_IN_CHAIN',
      { authority: shop.write('none.crt', '') },
    ],
  ];
  for (const [what, door, why, more] of cases) {
    const { client, lines } = opened(t, door.port, more);
    assert.deepEqual(await client.createFirm(firmA), unavailable, what);
    assert.deepEqual(
      lines(),
      [{ code: 'key_client.silent', op: 'firm.create', firm: firmA, why }],
      what,
    );
    // No word of a request went there.
    assert.deepEqual(door.requests, [], what);
  }
  // The other way round: ours is refused by the door.
  for (const pair of [
    strange.issue('/CN=id.api'),
    authority.issue('/CN=id.api', { from: -2, until: -1 }),
  ]) {
    const { client, lines } = opened(t, good.port, filesOf(pair, authority.cert));
    assert.deepEqual(await client.createFirm(firmA), unavailable);
    assert.equal(lines().length, 1);
    assert.equal(lines()[0]?.code, 'key_client.silent');
  }
  assert.deepEqual(good.requests, []);
});

test('key client: a new set in the same files is used by the next connection [ADR-021]', async (t) => {
  const next = shop.authority();
  const door = await standIn(t, () => saying({ ok: true }), next.issue('/CN=localhost'));
  const paths = filesOf(api, authority.cert, 'renewed');
  const { client, lines } = opened(t, door.port, paths);
  assert.deepEqual(await client.createFirm(firmA), unavailable);
  assert.equal(lines().length, 1);
  filesOf(api, next.cert, 'renewed');
  assert.deepEqual(await client.createFirm(firmA), { ok: true });
  // The certificate of the client too, which the real door reads.
  const real = await realDoor(t);
  const stranger = filesOf(authority.issue('/CN=id.other'), authority.cert, 'named');
  const named = opened(t, real.port, stranger).client;
  assert.deepEqual(await named.createFirm(firmB), no('not_allowed'));
  filesOf(api, authority.cert, 'named');
  assert.deepEqual(await named.createFirm(firmB), no('exists'));
});

test('key client: after its end there is no connection, no timer and no answer but one [ADR-021]', async (t) => {
  const running = (): number =>
    process.getActiveResourcesInfo().filter((name) => /Timeout|TCPSocket/.test(name)).length;
  const door = await standIn(t, (request) =>
    request.includes('leaf.fetch') ? goodLeaf() : undefined,
  );
  const before = running();
  const { client, lines } = opened(t, door.port);
  assert.ok((await client.leafKeys(firmA)).ok);
  // Sixteen wait for an answer, and four for a place.
  const hanging = Array.from({ length: 20 }, () => client.createFirm(firmA));
  await until('the calls', () => door.requests.length === 17);
  assert.ok(running() > before + 32);
  client.close();
  for (const answer of await atOnce(Promise.all(hanging))) assert.deepEqual(answer, unavailable);
  await until('the end of every connection', () => door.open.size === 0);
  await until('nothing left', () => running() <= before);
  assert.deepEqual(await client.leafKeys(firmA), unavailable);
  assert.deepEqual(await client.createFirm(firmA), unavailable);
  assert.equal(door.all(), 17);
  // Its own end is no trouble that the log has to tell of.
  assert.deepEqual(lines(), []);
});

test('key client: a call that had just begun when it was closed makes no connection [ADR-021]', async (t) => {
  const door = await standIn(t, () => saying({ ok: true }));
  const { client } = opened(t, door.port);
  const asked = client.createFirm(firmA);
  client.close();
  assert.deepEqual(await atOnce(asked), unavailable);
  await pause(100);
  assert.equal(door.all(), 0);
});

test('key client: no line of this file holds a key of it [NFR-KEY-09]', () => {
  assert.ok(given.length > 20 && said.length > 40);
  const text = said.join('');
  for (const form of given.flatMap(formsOf)) assert.ok(!text.includes(form));
});
