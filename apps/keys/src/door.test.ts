import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Agent, get, ServerResponse } from 'node:http';
import { Agent as SecureAgent } from 'node:https';
import { connect, type Socket } from 'node:net';
import { after, before, test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { createRecorder } from '@rcm/logger';
import { keyDoor, type Door } from './door.ts';
import { identities } from './identities.ts';
import type { KeyService, Response } from './service.ts';
import {
  answerOf,
  ask,
  call,
  callId,
  head,
  lineTo,
  message,
  requestOf,
  type Asking,
  type Line as Connected,
  type Place,
} from './test-support/caller.ts';
import { workshop, type Authority, type Pair } from './test-support/certificates.ts';

const shop = workshop();
after(shop.remove);
let authority: Authority;
let server: Pair;
let api: Pair;
before(() => {
  authority = shop.authority();
  server = authority.issue('/CN=localhost');
  api = authority.issue('/CN=id.api');
});

type Line = Record<string, unknown>;
interface Opened extends Place {
  door: Door;
  /** Every call of the core: who asked, and for what. */
  asked: [string, unknown][];
  /** The lines of the refusals, without what every line has. */
  lines: () => Line[];
}

/** A door in front of a core that a test gives. */
async function opened(
  t: TestContext,
  serve: KeyService['serve'] = () => Promise.resolve({ ok: true }),
  { timeLimit, write }: { timeLimit?: number; write?: () => void } = {},
): Promise<Opened> {
  const asked: [string, unknown][] = [];
  let text = '';
  const door = keyDoor({
    files: {
      certificate: Buffer.from(server.cert),
      key: Buffer.from(server.key),
      authority: Buffer.from(authority.cert),
    },
    identities,
    service: {
      serve: (identity, request) => {
        asked.push([identity, request]);
        return serve(identity, request);
      },
    },
    log: createRecorder({ service: 'keys', build: 'dev' }, (line) => {
      write?.();
      text += line;
    }),
    ...(timeLimit === undefined ? {} : { timeLimit }),
  });
  const port = await door.listen(0, '127.0.0.1');
  t.after(() => door.stop(0));
  return {
    door,
    port,
    ca: authority.cert,
    asked,
    lines: () =>
      text
        .split('\n')
        .slice(0, -1)
        .map((line) => {
          const { time, service, build, ...rest } = JSON.parse(line) as Line;
          assert.ok(time !== undefined && service === 'keys' && build === 'dev');
          return rest;
        }),
  };
}

const refusedBy = (more: Line): Line => ({ level: 'warn', code: 'keys.refused', ...more });
const fetchLeaf = { operation: 'leaf.fetch', firm: '0193a000-0000-7000-8000-00000000000a' };
const okText = answerOf({ ok: true });
const badRequest = { ok: false, reason: 'bad_request' };
const notAllowed = { ok: false, reason: 'not_allowed' };
const isNought = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0);
async function until(what: string, isSo: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!isSo()) {
    assert.ok(Date.now() < deadline, what);
    await pause(10);
  }
}

/** The texts of answers that were overwritten with noughts while the work ran. */
async function wiped(work: () => Promise<unknown>): Promise<string[]> {
  const contents: string[] = [];
  const own = Object.getOwnPropertyDescriptor(Buffer.prototype, 'fill');
  assert.ok(own);
  const fill = own.value as (...given: unknown[]) => unknown;
  Object.defineProperty(Buffer.prototype, 'fill', {
    ...own,
    value(this: Buffer, ...given: unknown[]) {
      if (given[0] === 0 && this.indexOf('{"ok":') === 0) contents.push(this.toString());
      return Reflect.apply(fill, this, given);
    },
  });
  try {
    await work();
  } finally {
    Object.defineProperty(Buffer.prototype, 'fill', own);
  }
  return contents;
}

test('key door: the certificate names the caller, and nothing that it sends does [LD-187, ADR-021]', async (t) => {
  const place = await opened(t);
  const answer = await call(place, api, requestOf(fetchLeaf), {
    headers: {
      'X-Forwarded-For': 'id.other',
      'X-Forwarded-Client-Cert': 'CN=id.other',
      From: 'other',
    },
  });
  assert.deepEqual([answer.status, answer.text], [200, okText]);
  assert.deepEqual(place.asked, [['api', fetchLeaf]]);
  const { date, connection, ...headers } = answer.headers;
  assert.ok(date !== undefined && connection !== undefined);
  assert.deepEqual(headers, {
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'content-length': String(okText.length),
  });
  assert.deepEqual(place.lines(), []);
});

test('key door: a certificate of ours with another name is refused before its body is read [LD-187, ADR-021]', async (t) => {
  const place = await opened(t);
  for (const [index, name] of [
    'rcm_application',
    'api',
    'id.',
    'id.API',
    'id.a.b',
    'id.unknown',
    'id.constructor',
    'xid.api',
    'id.api ',
  ].entries()) {
    const subject = `/CN=${name}`;
    const line = await lineTo(place, authority.issue(subject, {}));
    // Its body never comes.
    line.socket.write(head(100));
    await line.gone;
    assert.match(line.said(), /^HTTP\/1\.1 200 OK\r\n/, name);
    assert.ok(line.said().endsWith(JSON.stringify(notAllowed)), name);
    assert.equal(place.lines().length, index + 1);
    assert.deepEqual(place.lines().at(-1), refusedBy({ answer: 'not_allowed' }), name);
  }
  // Two names are none, though one of them would do.
  const two = await ask(place, authority.issue('/CN=id.api/CN=id.api'), fetchLeaf);
  assert.deepEqual(two.body, notAllowed);
  assert.deepEqual(place.asked, []);
});

test('key door: whoever has no certificate of ours that holds today gets no further than the handshake [LD-187, ADR-021]', async (t) => {
  const place = await opened(t);
  const callers: [what: string, pair: Pair | undefined, options?: object][] = [
    ['no certificate', undefined],
    ['of another authority', shop.authority().issue('/CN=id.api')],
    ['ended', authority.issue('/CN=id.api', { from: -2, until: -1 })],
    ['not yet valid', authority.issue('/CN=id.api', { from: 1, until: 2 })],
    ['for a server', server],
    ['TLS 1.2', api, { maxVersion: 'TLSv1.2', minVersion: 'TLSv1.2' }],
  ];
  for (const [index, [what, pair, options]] of callers.entries()) {
    const { socket, gone, said } = await lineTo(place, pair, options);
    if (!socket.destroyed) socket.write(message(fetchLeaf));
    await gone;
    assert.equal(said(), '', what);
    await until(`the line of: ${what}`, () => place.lines().length > index);
    assert.deepEqual(place.lines().slice(index), [refusedBy({ answer: 'not_allowed' })], what);
  }
  const from = place.lines().length;
  // Without encryption: no word of HTTP is answered.
  await assert.rejects(
    new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port: place.port, path: '/v1', agent: new Agent() }, resolve).on(
        'error',
        reject,
      );
    }),
  );
  await until('the line', () => place.lines().length > from);
  assert.deepEqual(place.lines().slice(from), [refusedBy({ answer: 'not_allowed' })]);
  assert.deepEqual(place.asked, []);
  // The control: the same caller with a certificate that holds.
  assert.equal((await ask(place, api, fetchLeaf)).status, 200);
});

test('key door: a session is not taken up again, so a certificate is looked at every time [LD-187]', async (t) => {
  const place = await opened(t);
  const sessions: Buffer[] = [];
  const first = await lineTo(place, api);
  first.socket.on('session', (session: Buffer) => sessions.push(session));
  first.socket.write(message(fetchLeaf));
  await until('the answer', () => first.said().includes(okText));
  await pause(50);
  first.socket.destroy();
  const { cert, key } = api;
  for (const session of sessions) {
    const again = await lineTo(place, { cert, key }, { session });
    assert.equal(again.socket.isSessionReused(), false);
    again.socket.destroy();
  }
});

test('key door: what is no request is refused by its status, and the core is not asked [LD-187]', async (t) => {
  const place = await opened(t);
  const good = requestOf(fetchLeaf);
  const long = (length: number): string =>
    requestOf({ a: 'x'.repeat(length - requestOf({ a: '' }).length) });
  const type = (text: string): Asking => ({ headers: { 'Content-Type': text } });
  const shapes: [status: number, body: string | Buffer, asking?: Asking][] = [
    [404, good, { path: '/' }],
    [404, good, { path: '/v1/' }],
    [404, good, { path: '/v1?x' }],
    [404, good, { path: '/healthz', method: 'GET' }],
    [405, good, { method: 'PUT' }],
    [405, '', { method: 'GET' }],
    [415, good, type('text/plain')],
    [415, good, type('application/json; charset=utf-16')],
    [415, good, type('')],
    [413, long(4097)],
    [413, long(4097), { headers: { 'Transfer-Encoding': 'chunked' } }],
    [400, ''],
    [400, `${good}${good}`],
    [400, `${good} x`],
    [400, `[${good}]`],
    [400, 'null'],
    [400, '"a"'],
    [400, `\ufeff${good}`],
    [400, Buffer.from(good, 'utf16le')],
    [400, '{"a":"\0"}'],
    [400, Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}')])],
    [400, good, { headers: { Expect: 'more' } }],
  ];
  for (const [index, [status, body, asking]] of shapes.entries()) {
    const what = `${String(status)} at ${String(index)}`;
    const answer = await call(place, api, body, asking);
    assert.deepEqual([answer.status, answer.body], [status, badRequest], what);
    assert.deepEqual(place.lines().slice(index), [
      refusedBy({ identity: 'api', status, answer: 'bad_request' }),
    ]);
  }
  assert.deepEqual(place.asked, []);
  // The longest that there may be, and a field that is no field of an object.
  assert.equal((await call(place, api, long(4096))).status, 200);
  assert.equal(
    (await call(place, api, `{"__proto__":{"operation":"leaf.fetch"},"id":"${callId}"}`)).status,
    200,
  );
  const request = place.asked[1]?.[1];
  assert.deepEqual(Object.getPrototypeOf(request), Object.prototype);
  assert.deepEqual(Object.keys(Object(request) as object), ['__proto__']);
});

test('key door: a request is named by 22 letters, and by nothing else [LD-208]', async (t) => {
  const place = await opened(t);
  const letters = 'Aa0_-'.padEnd(22, 'z');
  const named = (id: unknown): string => JSON.stringify({ ...fetchLeaf, id });
  const wrongs = [
    JSON.stringify(fetchLeaf),
    ...['', letters.slice(1), `${letters}z`, letters.repeat(100)].map(named),
    ...['+', '/', '=', '.', ' ', '\n', '\0', '"', 'é', '\ud83d'].flatMap((sign) =>
      [`${sign}${letters.slice(1)}`, `${letters.slice(1)}${sign}`].map(named),
    ),
    `${JSON.stringify({ ...fetchLeaf, id: letters }).slice(0, -2)}\\n"}`,
    ...[null, 1, true, [letters], { id: letters }].map(named),
    JSON.stringify({ ...fetchLeaf, Id: letters }),
  ];
  for (const [index, wrong] of wrongs.entries()) {
    const { status, text } = await call(place, api, wrong);
    // Nothing of what was sent comes back.
    assert.deepEqual([status, text], [400, JSON.stringify(badRequest)], wrong);
    assert.deepEqual(place.lines().slice(index), [
      refusedBy({ identity: 'api', status: 400, answer: 'bad_request' }),
    ]);
  }
  assert.deepEqual(place.asked, []);
  // The control. The core is not told the name: it knows every field that it takes.
  const { status, body } = await call(place, api, named(letters));
  assert.deepEqual([status, body], [200, { ok: true, id: letters }]);
  assert.deepEqual(place.asked, [['api', fetchLeaf]]);
});

test('key door: every answer to a request names it, a refusal and a mistake of ours too [LD-208]', async (t) => {
  const refusals = ['bad_request', 'not_allowed', 'not_found', 'exists', 'destroyed'] as const;
  const answers: (Response | Error)[] = [
    ...refusals.map((reason) => ({ ok: false as const, reason })),
    { ok: false, reason: 'exists', reference: '0193a000-0000-7000-8000-000000000071' },
    new Error('Seeded'),
  ];
  const place = await opened(t, () => {
    const answer = answers[place.asked.length - 1];
    return answer instanceof Error || !answer
      ? Promise.reject(new Error())
      : Promise.resolve(answer);
  });
  for (const [index, answer] of answers.entries()) {
    const id = String(index).padStart(22, '-');
    const { status, body } = await call(place, api, JSON.stringify({ ...fetchLeaf, id }));
    const said = answer instanceof Error ? { ok: false, reason: 'unavailable' } : answer;
    assert.deepEqual([status, body], [200, { ...said, id }]);
  }
});

test('key door: each answer is that of the request in hand, whichever is ready first [LD-208]', async (t) => {
  const firmOf = (at: number): string => `0193a000-0000-7000-8000-${String(at).padStart(12, '0')}`;
  const keys = new Map(Array.from({ length: 40 }, (_, at) => [firmOf(at), randomBytes(32)]));
  const place = await opened(t, async (_identity, request) => {
    const { firm } = request as { firm: string };
    // The last to ask is the first to be answered.
    await pause(200 - 5 * Number(firm.slice(-3)));
    return { ok: true, key: Uint8Array.from(keys.get(firm) ?? []) };
  });
  await Promise.all(
    [...keys].map(async ([firm, key], at) => {
      // A few at a time: not all may be at their handshake.
      await pause(20 * Math.floor(at / 8));
      const id = randomBytes(16).toString('base64url');
      const text = JSON.stringify({ operation: 'leaf.fetch', firm, id });
      const { body } = await call(place, api, text);
      assert.deepEqual(body, { ok: true, key: key.toString('base64'), id });
    }),
  );
  assert.equal(place.asked.length, 40);
});

test('key door: a request that lies about its length, or breaks off, is no request [LD-187]', async (t) => {
  const place = await opened(t, undefined, { timeLimit: 2000 });
  const text = requestOf(fetchLeaf);
  const saying = async (bytes: string, isEnded = false): Promise<string> => {
    const line = await lineTo(place, api);
    if (isEnded) line.socket.end(bytes);
    else line.socket.write(bytes);
    await line.gone;
    return line.said();
  };
  const refused = /^HTTP\/1\.1 400 Bad Request\r\n[^]*\{"ok":false,"reason":"bad_request"\}$/;
  // More is said to come than comes: one hangs up, and may miss the answer; one waits.
  await saying(head(500) + text, true);
  assert.match(await saying(head(500) + text), refused);
  assert.match(await saying(head(5) + text), refused);
  // No HTTP at all, a line of 9,000 bytes, and two lengths.
  assert.match(await saying('nothing\r\n\r\n'), refused);
  assert.match(await saying(`POST /${'v'.repeat(9000)} HTTP/1.1\r\n\r\n`), refused);
  assert.match(await saying(head(5, 'Content-Length: 6') + text), refused);
  assert.equal(place.lines().length, 6);
  for (const line of place.lines()) {
    assert.deepEqual([line.code, line.answer, line.status], ['keys.refused', 'bad_request', 400]);
  }
  assert.deepEqual(place.asked, []);

  // Fewer are said than come: the rest is another request, and is none.
  assert.match(await saying(`${message(fetchLeaf)}more\r\n\r\n`), refused);
  assert.deepEqual(place.asked, []);
  // Once the call has begun, its answer goes to nobody.
  const hanging = await opened(t, () => new Promise(() => undefined));
  const line = await lineTo(hanging, api);
  line.socket.write(message(fetchLeaf));
  await until('the call', () => hanging.asked.length > 0);
  line.socket.write('more\r\n\r\n');
  await line.gone;
  assert.equal(line.said(), '');

  // Two hundred headers, and a caller that asks whether it may send.
  const many = Array.from({ length: 200 }, (_, at) => `X-${String(at)}: 1`);
  const waits = await lineTo(place, api);
  waits.socket.write(head(Buffer.byteLength(text), ...many, 'Expect: 100-continue'));
  await until('it may send', () => waits.said() === 'HTTP/1.1 100 Continue\r\n\r\n');
  waits.socket.write(text);
  await until('the answer', () => waits.said().endsWith(okText));
  waits.socket.destroy();
});

test('key door: what the runtime would refuse by itself is refused by us, the name first [LD-187]', async (t) => {
  const place = await opened(t);
  const other = authority.issue('/CN=rcm_application');
  const text = requestOf(fetchLeaf);
  const length = `Content-Length: ${String(text.length)}`;
  const type = 'Content-Type: application/json';
  for (const [index, [status, bytes]] of (
    [
      [405, 'CONNECT a:1 HTTP/1.1\r\nHost: a:1\r\n\r\n'],
      [400, `POST /v1 HTTP/1.1\r\n${type}\r\n${length}\r\n\r\n${text}`],
      [400, 'nothing\r\n\r\n'],
      [400, `POST /${'v'.repeat(9000)} HTTP/1.1\r\n\r\n`],
      [400, `POST /v1 HTTP/1.1\r\nHost: a\r\nExpect: more\r\n${type}\r\n${length}\r\n\r\n${text}`],
    ] as const
  ).entries()) {
    for (const [pair, said, answer, line] of [
      [api, status, badRequest, { identity: 'api', status, answer: 'bad_request' }],
      [other, 200, notAllowed, { answer: 'not_allowed' }],
    ] as const) {
      const from = place.lines().length;
      const one = await lineTo(place, pair);
      one.socket.write(bytes);
      await one.gone;
      const [head = '', body = ''] = one.said().split('\r\n\r\n');
      const what = `${String(index)}: ${one.said()}`;
      assert.ok(head.startsWith(`HTTP/1.1 ${String(said)} `), what);
      assert.match(head, /\r\nConnection: close(?:\r\n|$)/, what);
      assert.match(head, /\r\nCache-Control: no-store\r\n/, what);
      assert.deepEqual(JSON.parse(body), answer, what);
      assert.deepEqual(place.lines().slice(from), [refusedBy(line)], what);
    }
  }
  assert.deepEqual(place.asked, []);
});

test('key door: a caller that is slow, or says nothing, is cut at its time [LD-187]', async (t) => {
  const place = await opened(t, undefined, { timeLimit: 2000 });
  const begun = performance.now();
  await Promise.all(
    [
      // Nothing; a head that never ends; a body, one byte at a time.
      { text: '', drip: '' },
      { text: 'POST /v1 HTTP/1.1\r\nX: ', drip: 'a' },
      { text: head(1000), drip: ' ' },
    ].map(async ({ text, drip }) => {
      const line = await lineTo(place, api);
      if (text !== '') line.socket.write(text);
      const timer = setInterval(() => drip !== '' && line.socket.write(drip), 100);
      await line.gone;
      clearInterval(timer);
      assert.ok(!line.said().includes('"ok":true'), text);
    }),
  );
  // One that never begins the handshake.
  const silent = connect(place.port, '127.0.0.1');
  silent.resume().on('error', () => undefined);
  await new Promise((resolve) => silent.once('close', resolve));
  const took = performance.now() - begun;
  assert.ok(took > 1000 && took < 8000, `it took ${String(took)} ms`);
  assert.deepEqual(place.asked, []);
});

test('key door: a head has five seconds and a request ten, and both are the times of the interface server [LD-187]', async (t) => {
  const place = await opened(t);
  const [byHead, byBody] = await Promise.all(
    ['POST /v1 HTTP/1.1\r\n', head(100)].map(async (text) => {
      const begun = performance.now();
      const line = await lineTo(place, api);
      line.socket.write(text);
      await line.gone;
      return performance.now() - begun;
    }),
  );
  assert.ok(byHead && byHead > 4900 && byHead < 8000, `the head had ${String(byHead)} ms`);
  assert.ok(byBody && byBody > 9900 && byBody < 13_000, `the body had ${String(byBody)} ms`);
});

test('key door: a certificate that ends lets its connection live, and opens no other [LD-187]', async (t) => {
  const place = await opened(t);
  const brief = authority.issue('/CN=id.api', { until: 3 / 86_400 });
  const line = await lineTo(place, brief);
  await pause(4000);
  line.socket.write(message(fetchLeaf));
  await until('the answer', () => line.said().endsWith(okText));
  await assert.rejects(ask(place, brief, fetchLeaf));
  assert.equal(place.asked.length, 1);
});

test('key door: a call that is sent before the last was answered ends the connection, and nothing is kept of it [LD-187]', async (t) => {
  const { answer, keys } = given();
  const release = Promise.withResolvers<Response>();
  const place = await opened(t, () => release.promise);
  const line = await lineTo(place, api);
  line.socket.write(message(fetchLeaf));
  await until('the call', () => place.asked.length > 0);
  line.socket.write(message(fetchLeaf).repeat(5));
  const began = performance.now();
  await line.gone;
  assert.ok(performance.now() - began < 1000, 'it is not waited for the first');
  // The first loses its answer with the others.
  release.resolve(answer);
  await pause(100);
  assert.equal(line.said(), '');
  assert.equal(place.asked.length, 1);
  assert.ok(keys.every(isNought));
});

test('key door: 200 calls over connections that are kept are each answered [NFR-KEY-05]', async (t) => {
  const place = await opened(t);
  const agent = new SecureAgent({ keepAlive: true, maxSockets: 10 });
  t.after(() => {
    agent.destroy();
  });
  let connected = 0;
  agent.on('free', () => (connected += 1));
  const answers = await Promise.all(
    Array.from({ length: 200 }, () =>
      call(place, api, requestOf(fetchLeaf), { agent }).then(({ status }) => status),
    ),
  );
  assert.deepEqual([...new Set(answers)], [200]);
  assert.ok(connected > 0, 'the connections were kept');
  assert.equal(place.asked.length, 200);
});

/** So many connections of the caller, a few at a time: not all may be at their handshake. */
async function manyLines(place: Place, count: number, options = {}): Promise<Connected[]> {
  const lines: Connected[] = [];
  while (lines.length < count) {
    const few = Array.from({ length: 8 }, () => lineTo(place, api, options));
    lines.push(...(await Promise.all(few)));
  }
  return lines;
}

test('key door: whoever says nothing holds few places, and not for long, so our own are let in [LD-187]', async (t) => {
  const place = await opened(t);
  // Two hundred that are back as soon as they were sent away.
  let isOver = false;
  let opens = 0;
  const silent = new Set<Socket>();
  const open = (): void => {
    if (isOver) return;
    opens += 1;
    const socket = connect(place.port, '127.0.0.1').resume();
    silent.add(socket.on('error', () => undefined));
    socket.once('close', () => {
      silent.delete(socket);
      setTimeout(open, 10);
    });
  };
  const began = performance.now();
  for (let count = 0; count < 200; count += 1) open();
  await pause(1500);
  for (let turn = 0; turn < 30; turn += 1) {
    assert.equal((await ask(place, api, fetchLeaf)).status, 200, String(turn));
    await pause(50);
  }
  isOver = true;
  for (const socket of silent) socket.destroy();
  const seconds = (performance.now() - began) / 1000;
  assert.ok(opens > 1000, 'the control: they came back');
  const lines = place.lines();
  assert.ok(lines.length >= 2 && lines.length <= seconds + 1, `${String(lines.length)} lines`);
  assert.deepEqual(lines[0], refusedBy({ answer: 'not_allowed', reason: 'handshakes' }));
});

test('key door: a handshake has two seconds in all, however its bytes come [LD-187]', async (t) => {
  const place = await opened(t);
  for (const bytes of ['', '\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03']) {
    // Nothing, and the first bytes of a greeting, one now and then.
    const from = place.lines().length;
    const began = performance.now();
    const socket = connect(place.port, '127.0.0.1').resume();
    socket.on('error', () => undefined);
    let at = 0;
    const timer = setInterval(() => {
      if (bytes !== '') socket.write(Buffer.from([bytes.charCodeAt(at++ % bytes.length)]));
    }, 400);
    await new Promise((resolve) => socket.once('close', resolve));
    clearInterval(timer);
    const took = performance.now() - began;
    assert.ok(took > 1900 && took < 3500, `it took ${String(took)} ms`);
    assert.deepEqual(place.lines().slice(from), [
      refusedBy({ answer: 'not_allowed', reason: 'handshake_late' }),
    ]);
  }
  // One that hangs up by itself is no refusal of a certificate.
  await pause(1100);
  const from = place.lines().length;
  const gone = connect(place.port, '127.0.0.1');
  await new Promise((resolve) => gone.once('connect', resolve));
  gone.destroy();
  await until('the line', () => place.lines().length > from);
  assert.deepEqual(place.lines().slice(from), [
    refusedBy({ answer: 'not_allowed', reason: 'hung_up' }),
  ]);
});

test('key door: 64 are connected at once, and the next is not let in [LD-187]', async (t) => {
  const place = await opened(t);
  const lines = await manyLines(place, 64);
  assert.ok(lines.every(({ socket }) => socket.authorized));
  const next = await lineTo(place, api);
  await next.gone;
  assert.equal(next.socket.authorized, false);
  assert.deepEqual(place.lines(), [refusedBy({ answer: 'not_allowed', reason: 'places' })]);
  lines[0]?.socket.destroy();
  // The door hears of the end a moment later.
  await until('there is a place', () => {
    return lines[0]?.socket.destroyed ?? false;
  });
  await pause(100);
  assert.equal((await ask(place, api, fetchLeaf)).status, 200);
  for (const { socket } of lines) socket.destroy();
});

test('key door: whoever was refused keeps no place, though it never hangs up [LD-187]', async (t) => {
  const place = await opened(t);
  const lines = await manyLines(place, 64, { allowHalfOpen: true });
  t.after(() => {
    for (const { socket } of lines) socket.destroy();
  });
  for (const { socket } of lines) socket.write('nothing\r\n\r\n');
  await until('all are answered', () => lines.every(({ said }) => said().endsWith('}')));
  await pause(100);
  assert.equal((await ask(place, api, fetchLeaf)).status, 200);
});

/** An answer with keys, and the bytes that the core gave. */
function given(count = 1): { answer: Response; keys: Buffer[]; texts: string[] } {
  const keys = Array.from({ length: count }, () => randomBytes(32));
  const texts = keys.map((key) => key.toString('base64'));
  const versions = keys.map((key, at) => ({ version: at + 1, key }));
  return { answer: { ok: true, data: { newest: count, keys: versions } }, keys, texts };
}

test('key door: every key goes out as base64, and no buffer of it is left [NFR-KEY-09]', async (t) => {
  const { answer, keys, texts } = given(3);
  const place = await opened(t, () => Promise.resolve(answer));
  let text = '';
  const overwritten = await wiped(async () => {
    const got = await ask(place, api, fetchLeaf);
    text = got.text;
    await pause(50);
  });
  assert.deepEqual(JSON.parse(text), {
    ok: true,
    data: { newest: 3, keys: texts.map((key, at) => ({ version: at + 1, key })) },
    id: callId,
  });
  assert.deepEqual(overwritten, [text]);
  assert.ok(keys.every(isNought));
});

test('key door: a caller that is gone, or does not read, leaves no key behind [NFR-KEY-09]', async (t) => {
  // Gone while the core works.
  const first = given();
  const started = Promise.withResolvers<undefined>();
  const ready = Promise.withResolvers<Response>();
  const place = await opened(t, () => {
    started.resolve(undefined);
    return ready.promise;
  });
  const line = await lineTo(place, api);
  line.socket.write(message(fetchLeaf));
  await started.promise;
  line.socket.destroy();
  await pause(100);
  const gone = await wiped(async () => {
    ready.resolve(first.answer);
    await pause(100);
  });
  assert.equal(gone.length, 1);
  assert.ok(gone[0]?.includes(first.texts[0] ?? 'none'));
  assert.ok(first.keys.every(isNought));

  // One that takes only a part of a long answer: cut at its time, or gone by itself.
  for (const isCut of [true, false]) {
    const long = given(400_000);
    const other = await opened(t, () => Promise.resolve(long.answer), { timeLimit: 2000 });
    const slow = await lineTo(other, api);
    slow.socket.pause();
    const overwritten = await wiped(async () => {
      slow.socket.write(message(fetchLeaf));
      await until('the core is asked', () => other.asked.length > 0);
      await pause(isCut ? 3500 : 200);
      if (isCut) slow.socket.resume();
      else slow.socket.destroy();
      await slow.gone;
      await pause(200);
    });
    assert.ok(slow.said().length < 400_000 * 44, 'not all of it came');
    assert.equal(overwritten.length, 1);
    assert.ok(overwritten[0]?.includes(long.texts.at(-1) ?? 'none'));
    assert.ok(long.keys.every(isNought));
  }
});

test('key door: a caller that goes between the head and the body of its answer harms nothing [NFR-KEY-09]', async (t) => {
  const { answer, keys, texts } = given();
  let turn = 0;
  const place = await opened(t, () => {
    turn += 1;
    return Promise.resolve(turn === 1 ? answer : { ok: true });
  });
  const flush = Reflect.get(ServerResponse.prototype, 'flushHeaders');
  const cutting = function (this: ServerResponse): void {
    Reflect.apply(flush, this, []);
    this.socket?.destroy();
  };
  t.mock.method(ServerResponse.prototype, 'flushHeaders', cutting, { times: 1 });
  const overwritten = await wiped(async () => {
    const line = await lineTo(place, api);
    line.socket.write(message(fetchLeaf));
    await line.gone;
    await pause(100);
    assert.doesNotMatch(line.said(), /\{/);
  });
  assert.equal(overwritten.length, 1);
  assert.ok(overwritten[0]?.includes(texts[0] ?? 'none'));
  assert.ok(keys.every(isNought));
  assert.equal((await ask(place, api, fetchLeaf)).text, okText);
});

test('key door: what is still held is overwritten when the process has to end [NFR-KEY-09]', async (t) => {
  const long = given(400_000);
  const place = await opened(t, () => Promise.resolve(long.answer));
  const line = await lineTo(place, api);
  line.socket.pause();
  line.socket.write(message(fetchLeaf));
  await until('the core is asked', () => place.asked.length > 0);
  await pause(500);
  const overwritten = await wiped(() => {
    place.door.wipe();
    return Promise.resolve();
  });
  assert.equal(overwritten.length, 1);
  assert.ok(overwritten[0]?.includes(long.texts.at(-1) ?? 'none'));
  line.socket.destroy();
});

test('key door: a mistake of ours is answered as unavailable, and the next call works [LD-187, ADR-021]', async (t) => {
  let count = 0;
  const place = await opened(t, () => {
    count += 1;
    if (count === 1) return Promise.reject(new Error('Seeded'));
    if (count === 2) throw new Error('Seeded');
    // An answer that cannot be written.
    if (count === 3) return Promise.resolve({ ok: true, key: randomBytes(31) });
    return Promise.resolve({ ok: true });
  });
  for (let turn = 1; turn <= 3; turn += 1) {
    const { status, text } = await ask(place, api, fetchLeaf);
    const unavailable = answerOf({ ok: false, reason: 'unavailable' });
    assert.deepEqual([status, text], [200, unavailable], String(turn));
  }
  assert.equal((await ask(place, api, fetchLeaf)).text, okText);
});

test('key door: a refusal without its line is unavailable, and the door goes on [NFR-KEY-05]', async (t) => {
  let isLost = true;
  const place = await opened(t, undefined, {
    write: () => {
      if (isLost) throw new Error('EPIPE');
    },
  });
  const unavailable = '{"ok":false,"reason":"unavailable"}';
  const other = authority.issue('/CN=rcm_application');
  assert.equal((await ask(place, other, fetchLeaf)).text, unavailable);
  const { status, text } = await call(place, api, '[]');
  assert.deepEqual([status, text], [200, unavailable]);
  // Nor does one end it that is refused before there is somebody to answer.
  await (
    await lineTo(place, undefined)
  ).gone;
  const line = await lineTo(place, api);
  line.socket.write('nothing\r\n\r\n');
  await line.gone;
  assert.equal(line.said(), '');
  isLost = false;
  assert.deepEqual((await ask(place, other, fetchLeaf)).body, notAllowed);
  assert.equal(place.lines().length, 1);
});

test('key door: a stop answers the calls that run, and nobody else [LD-187]', async (t) => {
  let release = (): void => undefined;
  const place = await opened(t, () => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    release = () => {
      resolve({ ok: true });
    };
    return promise;
  });
  const idle = await lineTo(place, api);
  const running = await lineTo(place, api);
  running.socket.write(message(fetchLeaf));
  await until('the call', () => place.asked.length > 0);
  const began = performance.now();
  const stopped = place.door.stop(10_000);
  await idle.gone;
  await assert.rejects(ask(place, api, fetchLeaf));
  release();
  await stopped;
  assert.ok(performance.now() - began < 5000);
  await running.gone;
  assert.match(running.said(), /\r\nConnection: close\r\n[^]*\{"ok":true,"id":"[^"]+"\}$/);

  // One that does not end is cut at the limit.
  const other = await opened(t, () => new Promise(() => undefined));
  const cut = await lineTo(other, api);
  cut.socket.write(message(fetchLeaf));
  await until('the call', () => other.asked.length > 0);
  const from = performance.now();
  await other.door.stop(500);
  const took = performance.now() - from;
  assert.ok(took > 450 && took < 3000, `it took ${String(took)} ms`);
  await cut.gone;
});
