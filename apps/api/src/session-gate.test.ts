import assert from 'node:assert/strict';
import { createHash, createHmac, createSecretKey, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { catalogue, rows } from '@rcm/catalogue';
import type { Call, Result } from '@rcm/dispatcher';
import { createLogger } from '@rcm/logger';
import { startServer, type Pooler } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler } from '@rcm/test-product';
import type { FastifyInstance } from 'fastify';
import { actions } from './actions.ts';
import { createApp, type AppOptions } from './app.ts';
import { operations } from './operations.ts';
import { originOf, sessionGate, tokenIn, withoutProof } from './session-gate.ts';
import { resolvedBy, runServer } from './test-support/run-server.ts';
import { fixture, tokenOf as sessionOf } from './test-support/samples.ts';

/** Invented, and plainly so. */
const ours = 'https://hub.invented.example';
const bytes = 'k'.repeat(32);
const token = 'A'.repeat(43);
/** The proof of that token under those bytes, computed outside this program. */
const proof = 'wQwgJI2_PMwnF2i-pHu8minQ9R6OLoSU8-ipiwpZvnc';
const cookie = `__Host-sid=${token}`;
const sessions = { origin: ours, secret: createSecretKey(bytes, 'utf8') };

const proofPath = '/api/session/proof';
const upload = `/api/upload/${randomUUID()}/${randomUUID()}/0`;
/** The two routes that take a body: how each is asked, and the most that it takes. */
const taking = [
  { method: 'POST', path: '/api/op/sample.any', type: 'application/json', limit: 1_048_576 },
  { method: 'PUT', path: upload, type: 'application/octet-stream', limit: 8_388_608 },
] as const;
const ticket = 'T'.repeat(43);
const download = { method: 'GET', path: `/api/download/firm/${ticket}` } as const;
const everyRoute = [...taking, { method: 'GET', path: proofPath }, download] as const;

interface Answered {
  status: number | undefined;
  headers: Record<string, unknown>;
  said: Record<string, unknown> | null;
}
type Headers = Record<string, string | string[] | null>;

/**
 * One request over a socket, each header as often as it is given and none that is null. With a
 * `length` it says that a body of so many bytes comes, and sends none of it but `first`: whoever
 * waits for the body does not answer.
 */
async function ask(
  port: number,
  { method, path }: { method: string; path: string },
  headers: Headers,
  body: string | { length: number; first?: string } = '',
): Promise<Answered> {
  const all: Headers = {
    host: `127.0.0.1:${String(port)}`,
    'content-length': String(body.length),
    ...headers,
  };
  const lines = Object.entries(all).flatMap(([name, value]) =>
    value === null ? [] : [value].flat().flatMap((one) => [name, one]),
  );
  const asked = request({ host: '127.0.0.1', port, method, path, headers: lines });
  asked.on('error', () => undefined);
  if (typeof body === 'string') asked.end(body);
  else if (body.first === undefined) asked.flushHeaders();
  else asked.write(body.first);
  const [answer] = (await once(asked, 'response')) as [
    AsyncIterable<Buffer> & { statusCode?: number; headers: Record<string, unknown> },
  ];
  let text = '';
  for await (const chunk of answer) text += chunk.toString();
  asked.destroy();
  return {
    status: answer.statusCode,
    headers: answer.headers,
    said: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
  };
}

/** All that a page of ours sends, and the browser with it. */
const right: Headers = { 'sec-fetch-site': 'same-origin', cookie, 'x-request-proof': proof };
const refused = { answer: 'refused', words: 'You cannot do this.' };
const signedOut = { answer: 'signed_out', words: 'You are not signed in.' };
const stale = { answer: 'proof_stale', words: 'Please try that again.' };
/** The status and the body of an answer that has the two headers, as all of them here have. */
function marked({ status, headers, said }: Answered): unknown[] {
  assert.equal(headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(headers['cache-control'], 'no-store');
  assert.deepEqual(
    Object.keys(headers).filter((name) => name.startsWith('access-control')),
    [],
  );
  return [status, said];
}

/** The app of the server, without a process, and what it gave its dispatcher and its log. */
interface Made {
  app: FastifyInstance;
  calls: Call[];
  lines: string[];
}
function made(options: AppOptions = {}, result: Result = { answer: 'ok', output: {} }): Made {
  const calls: Call[] = [];
  const lines: string[] = [];
  const log = createLogger({ service: 'api', build: 'dev' }, (line) => void lines.push(line));
  const dispatch = (call: Call): Promise<Result> => {
    calls.push(call);
    return Promise.resolve(result);
  };
  return {
    app: createApp(log, 'dev', {
      operations: { dispatch, stillLive: () => Promise.resolve('live') },
      sessions,
      // Nothing is written there: the dispatcher of these tests gives no document.
      downloads: tmpdir(),
      ...options,
    }),
    calls,
    lines,
  };
}
async function listening(
  t: TestContext,
  ...how: Parameters<typeof made>
): Promise<Made & { port: number }> {
  const one = made(...how);
  await one.app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => one.app.close());
  return { ...one, port: (one.app.server.address() as AddressInfo).port };
}

test('gate: a request from our own page with its cookie and its proof reaches the dispatcher as its session [SR-P1-002, FR-P1-020]', async (t) => {
  const { port, calls } = await listening(t);
  for (const route of taking) {
    const answered = await ask(port, route, { ...right, 'content-type': route.type }, '{}');
    assert.deepEqual(marked(answered), [200, { answer: 'ok', output: {} }], route.path);
  }
  assert.deepEqual(
    calls.map((call) => [call.name, call.token]),
    [
      ['sample.any', token],
      ['file.upload.chunk', token],
    ],
  );
});

test('gate: another site is refused on every route before the body is read [SR-P1-002]', async (t) => {
  const { port, calls } = await listening(t);
  const away: Headers[] = [
    // Alone, and with our origin beside it: where a browser says the site, that alone counts.
    ...[
      ...['cross-site', 'same-site', 'none', 'SAME-ORIGIN', 'same-origin, same-origin', ''],
      ['same-origin', 'same-origin'],
      ['same-origin', 'cross-site'],
      ['cross-site', 'same-origin'],
    ].flatMap((site) => [{ 'sec-fetch-site': site }, { 'sec-fetch-site': site, origin: ours }]),
    ...[
      ...['https://hub.other.example', 'null', '', 'https://hub.invented.example.other.example'],
      ...[`${ours}/`, `${ours}:8443`, 'http://hub.invented.example', 'https://invented.example'],
      ...[`${ours}?a`, `${ours}#a`, 'https://a@hub.invented.example', `${ours}, ${ours}`],
      ...['hub.invented.example', '//hub.invented.example', 'https:\\\\hub.invented.example'],
      ...['https:hub.invented.example', 'https://hub.invented.%65xample'],
    ].map((origin) => ({ 'sec-fetch-site': null, origin })),
    { 'sec-fetch-site': null, origin: [ours, ours] },
    { 'sec-fetch-site': null, origin: ['https://hub.other.example', ours] },
    // Neither. The name of the host, which the caller writes, is not asked.
    { 'sec-fetch-site': null },
    { 'sec-fetch-site': null, host: 'hub.invented.example' },
  ];
  for (const route of everyRoute) {
    for (const headers of away) {
      // Of a type and a size that no route takes, and it never comes.
      const sent = { ...right, 'content-type': 'text/xml', ...headers };
      const answered = await ask(port, route, sent, { length: 9_000_000 });
      const what = `${route.path} ${JSON.stringify(headers)}`;
      assert.deepEqual(marked(answered), [403, refused], what);
      assert.equal(answered.headers['set-cookie'], undefined);
    }
  }
  assert.equal(calls.length, 0);
});

test('gate: a browser that says no site passes with our own origin, however it is written [SR-P1-002]', async (t) => {
  const { port } = await listening(t);
  for (const origin of [ours, 'https://HUB.Invented.example', `${ours}:443`]) {
    for (const route of everyRoute) {
      const type = 'type' in route ? { 'content-type': route.type } : {};
      const sent = { ...right, ...type, 'sec-fetch-site': null, origin };
      const answered = await ask(port, route, sent, route.method === 'GET' ? '' : '{}');
      // The dispatcher here has no document for a ticket.
      const status = route === download ? 404 : 200;
      assert.equal(marked(answered)[0], status, `${route.path} ${origin}`);
    }
  }
});

test('gate: an origin is a scheme, a host and a port, and nothing that has to be guessed [SR-P1-002]', () => {
  for (const [text, origin] of [
    ['https://a.example', 'https://a.example'],
    ['HTTPS://A.example:443', 'https://a.example'],
    ['https://a.example:8443', 'https://a.example:8443'],
    ['http://localhost:4100', 'http://localhost:4100'],
    ['http://[::1]:4100', 'http://[::1]:4100'],
  ] as const) {
    assert.equal(originOf(text), origin);
  }
  for (const text of [
    ...['', 'null', 'https://', 'https://a.example/', ' https://a.example', 'https://a.example '],
    ...['https://a.example\n', 'https://a b', 'https://a.example:65536', 'ftp://a.example'],
    ...['https://[::1', 'https://a.example\\', 'https://\u00e4.example', 'https://a,b'],
  ]) {
    assert.equal(originOf(text), null, JSON.stringify(text));
  }
});

test('gate: a method that a route does not take is told so after the origin, and before the cookie [SR-P1-002]', async (t) => {
  const { port, calls } = await listening(t);
  const error = { error: 'method_not_allowed' };
  for (const [path, allow] of [
    ['/api/op/sample.any', 'POST'],
    [upload, 'PUT'],
    [proofPath, 'GET'],
    [download.path, 'GET'],
  ] as const) {
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
      if (method === allow) continue;
      const own = await ask(port, { method, path }, { 'sec-fetch-site': 'same-origin' });
      const what = `${method} ${path}`;
      assert.deepEqual(marked(own), [405, method === 'HEAD' ? null : error], what);
      assert.equal(own.headers.allow, allow);
      const foreign = await ask(
        port,
        { method, path },
        { 'sec-fetch-site': 'cross-site', 'access-control-request-method': allow },
      );
      assert.deepEqual(marked(foreign), [403, method === 'HEAD' ? null : refused], what);
    }
  }
  assert.equal(calls.length, 0);
});

/** Of no session: there is none, there are two, or it is not in the one plain form. */
const noSession: (string | string[] | null)[] = [
  ...[null, '', 'other=1', '__Host-sid=', '__Host-sid'],
  ...[`${cookie}; ${cookie}`, `${cookie}; __Host-sid=${'B'.repeat(43)}`, `${cookie}; __Host-sid`],
  ...[`${cookie}; __Host-sid=`, `__Host-sid =${token}; ${cookie}`],
  [cookie, cookie],
  ...[`__Host-sid=${'A'.repeat(42)}`, `__Host-sid=${'A'.repeat(44)}`],
  ...['+', '/', '=', '.', '%', ',', '\u00e9'].map((sign) => `__Host-sid=${'A'.repeat(42)}${sign}`),
  ...['sid', '__Host-psid', '__Host-osid', '__host-sid', '__HOST-SID', 'x__Host-sid'].map(
    (name) => `${name}=${token}`,
  ),
  ...[`__Host-sid="${token}"`, `__Host-sid= ${token}`, `__Host-sid =${token}`],
  ...[`${cookie} ; a=1`, `a=1;  ${cookie}`, `a=1;\t${cookie}`, `a=1, ${cookie}`],
  `a="; ${cookie}"`,
];
/** Of our session, whatever else a browser sends beside it. */
const itsSession: (string | string[])[] = [
  ...[cookie, `${cookie};`, `a=1; ${cookie}`, `a=1;${cookie}; b=2`, `; ${cookie}; ;`],
  ...[`sid=${'B'.repeat(43)}; ${cookie}; __Host-psid=${'B'.repeat(43)}`],
  ...[`__host-sid=${'B'.repeat(43)}; ${cookie}`, `a=b=c; ${cookie}; "`],
  ['a=1', cookie],
];

test('gate: the token is the value of the one cookie of its name, in its plain form [FR-P1-020]', () => {
  const read = (sent: string | string[] | null): string | null => tokenIn([sent ?? []].flat());
  for (const sent of noSession) assert.equal(read(sent), null, JSON.stringify(sent));
  for (const sent of itsSession) assert.equal(read(sent), token, JSON.stringify(sent));

  const crowd = Array.from({ length: 200 }, (_, at) => `c${String(at)}=${'v'.repeat(36)}`);
  crowd[137] = cookie;
  const header = crowd.join('; ');
  assert.ok(header.length > 8192);
  assert.equal(read(header), token);
  // Many times what a server is ever sent: only what grows with its square is slow here.
  for (const part of ['=', ';', ' ', 'a', '__Host-si', ' ;', '__Host-sid ']) {
    const at = performance.now();
    assert.equal(read(part.repeat(500_000)), null);
    assert.ok(performance.now() - at < 5000, `${JSON.stringify(part)} takes too long`);
  }
});

test('gate: without the one cookie the caller is signed out, before the proof and the body [FR-P1-020]', async (t) => {
  const { port, calls } = await listening(t);
  for (const route of everyRoute) {
    for (const sent of noSession) {
      const headers = {
        ...right,
        cookie: sent,
        'x-request-proof': null,
        'content-type': 'text/xml',
      };
      const answered = await ask(port, route, headers, { length: 9_000_000 });
      assert.deepEqual(marked(answered), [401, signedOut], `${route.path} ${String(sent)}`);
      assert.equal(answered.headers['set-cookie'], undefined);
    }
  }
  assert.equal(calls.length, 0);
  for (const sent of itsSession) {
    const type = { 'content-type': 'application/json' };
    const answered = await ask(port, taking[0], { ...right, ...type, cookie: sent }, '{}');
    assert.equal(marked(answered)[0], 200, String(sent));
  }
  assert.equal(calls.length, itsSession.length);
});

test('gate: without the proof of its session a request is stale, before the body is read [SR-P1-002]', async (t) => {
  const { port, calls } = await listening(t);
  const { proofOf } = sessionGate(sessions);
  const wrong: Record<string, string | string[] | null> = {
    none: null,
    empty: '',
    twice: [proof, proof],
    'twice in one': `${proof}, ${proof}`,
    'a wrong one and the right one': [proofOf('B'.repeat(43)), proof],
    'of another session': proofOf('B'.repeat(43)),
    'its first sign changed': `${proof.startsWith('x') ? 'y' : 'x'}${proof.slice(1)}`,
    'its last sign changed': `${proof.slice(0, -1)}${proof.endsWith('x') ? 'y' : 'x'}`,
    'one sign less': proof.slice(0, -1),
    'one sign more': `${proof}A`,
    'in quotes': `"${proof}"`,
    'of 43 signs and more bytes': `${proof.slice(0, -1)}\u00e9`,
    'the token itself': token,
  };
  for (const route of taking) {
    for (const [what, sent] of Object.entries(wrong)) {
      const headers = { ...right, 'content-type': 'text/xml', 'x-request-proof': sent };
      const answered = await ask(port, route, headers, { length: 9_000_000 });
      assert.deepEqual(marked(answered), [403, stale], `${route.path} ${what}`);
      assert.equal(answered.headers['set-cookie'], undefined);
      assert.equal(answered.headers['retry-after'], undefined);
    }
    // With the right one it is the type that is wrong, and then the size.
    const typed = await ask(port, route, { ...right, 'content-type': 'text/xml' }, '<');
    assert.deepEqual(marked(typed), [415, { error: 'bad_request' }]);
    const large = await ask(
      port,
      route,
      { ...right, 'content-type': route.type },
      { length: route.limit + 1 },
    );
    assert.deepEqual(marked(large), [413, { error: 'bad_request' }]);
  }
  assert.equal(calls.length, 0);
});

/** The routes of the interface as the server itself lists them, each with a request for it. */
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const listed: Record<string, { method: string; path: string }> = {
  '/api/session/proof': { method: 'GET', path: proofPath },
  '/api/op/:name(^.+$)': taking[0],
  [`/api/upload/:practice(^${uuid}$)/:upload(^${uuid}$)/:offset(^\\d{1,9}$)`]: taking[1],
  [`/api/download/:practice(^(?:firm|${uuid})$)/:ticket(^[A-Za-z0-9_-]{43}$)`]: download,
};

test('gate: every route of the server asks for the proof but that of the proof and the download [SR-P1-002, LD-218]', async (t) => {
  assert.deepEqual(
    [...withoutProof],
    [
      '/api/session/proof',
      `/api/download/:practice(^(?:firm|${uuid})$)/:ticket(^[A-Za-z0-9_-]{43}$)`,
    ],
  );
  const { app } = made();
  const table = new Set<string>();
  app.addHook('onRoute', ({ url }) => void table.add(url));
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const { port } = app.server.address() as AddressInfo;
  const served = [...table].filter((url) => !['/healthz', '/readyz'].includes(url));
  assert.deepEqual(served.sort(), Object.keys(listed).sort(), 'a route that is not in this list');
  for (const url of served) {
    const route = listed[url];
    assert.ok(route);
    const answered = await ask(port, route, { ...right, 'x-request-proof': null });
    if (withoutProof.has(url)) assert.notEqual(answered.said?.answer, 'proof_stale', url);
    else assert.deepEqual(marked(answered), [403, stale], url);
  }
});

test('gate: a route that forgot to ask for the proof is not let off by that [SR-P1-002, LD-218]', async (t) => {
  const { app, calls } = made();
  app.addHook('onRoute', (route) => {
    // As one that takes the token and asks for nothing beside it, and calls itself a download.
    if (!route.url.startsWith('/api/op/')) return;
    route.config = { op: 'file.download' };
    route.onRequest = (request, _reply, next) => {
      request.sessionToken = token;
      next();
    };
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const { port } = app.server.address() as AddressInfo;
  const sent = { ...right, 'content-type': 'application/json' };
  const without = { ...sent, 'x-request-proof': null };
  assert.deepEqual(marked(await ask(port, taking[0], without, { length: 9_000 })), [403, stale]);
  assert.equal(calls.length, 0);
  assert.equal(marked(await ask(port, taking[0], sent, '{}'))[0], 200);
});

test('download: a link of our own page is enough with the cookie, and a proof beside it is nothing [SR-P1-002, LD-218]', async (t) => {
  const { port, calls } = await listening(t);
  const link = { 'sec-fetch-site': 'same-origin', cookie };
  const notFound = { answer: 'not_found', words: 'This was not found.' };
  // Whatever proof it has: the ticket decides, and the dispatcher of these tests knows none.
  for (const sent of [null, proof, `${proof}A`, '', [proof, proof]]) {
    const answered = await ask(port, download, { ...link, 'x-request-proof': sent });
    assert.deepEqual(marked(answered), [404, notFound], String(sent));
  }
  assert.deepEqual(
    calls.map((call) => [call.name, call.token, call.input]),
    Array(5).fill(['file.download.take', token, { practice: null, ticket }]),
  );
  calls.length = 0;
  for (const [headers, wanted] of [
    [{ ...link, cookie: null }, [401, signedOut]],
    [{ ...link, 'sec-fetch-site': 'cross-site' }, [403, refused]],
    [{ ...link, 'sec-fetch-site': 'same-site' }, [403, refused]],
    // As an address that is typed, or opened from outside a browser.
    [{ ...link, 'sec-fetch-site': 'none' }, [403, refused]],
    [{ ...link, 'sec-fetch-site': null }, [403, refused]],
    [{ ...link, 'sec-fetch-site': null, origin: 'https://hub.other.example' }, [403, refused]],
  ] as [Headers, unknown[]][]) {
    // A right proof does not help either.
    for (const sent of [null, proof]) {
      const answered = await ask(port, download, { ...headers, 'x-request-proof': sent });
      assert.deepEqual(marked(answered), wanted, JSON.stringify(headers));
      assert.equal(answered.headers['set-cookie'], undefined);
    }
  }
  assert.equal(calls.length, 0);
});

test('proof route: it gives the proof of the session of the cookie, and asks for none [SR-P1-002]', async (t) => {
  const { port, calls, lines } = await listening(t);
  const headers = { 'sec-fetch-site': 'same-origin', cookie };
  const answered = await ask(port, { method: 'GET', path: proofPath }, headers);
  assert.deepEqual(marked(answered), [200, { proof }]);
  assert.equal(answered.headers['set-cookie'], undefined);
  assert.equal(calls.length, 0);
  // The vector once more, with its parts written out.
  const byHand = createHmac('sha256', bytes)
    .update(
      Buffer.concat([
        Buffer.from('rcm.request-proof.v1'),
        Buffer.from([0]),
        createHash('sha256').update(token).digest(),
      ]),
    )
    .digest('base64url');
  assert.equal(byHand, proof);
  assert.equal(sessionGate(sessions).proofOf(token), proof);
  assert.equal((JSON.parse(lines.at(-1) ?? '') as { op: string }).op, 'session.proof');
});

test('gate: an answer under /api/ that no route gave has the two headers too, and one elsewhere has not [SR-P1-002]', async (t) => {
  const { port } = await listening(t);
  for (const path of ['/api/', '/api/none', '/api/op/', '/api/session', '/api/op/%zz']) {
    const answered = await ask(port, { method: 'GET', path }, {});
    assert.deepEqual(marked(answered), [404, { error: 'not_found' }], path);
  }
  const long = await ask(port, { method: 'POST', path: `/api/op/${'n'.repeat(5000)}` }, right);
  assert.equal(marked(long)[0], 404);
  const unknown = await ask(port, { method: 'PROPFIND', path: '/api/op/sample.any' }, right);
  assert.equal(marked(unknown)[0], 404);
  // Neither the origin nor a cookie is asked of those who look after the server.
  for (const [path, status] of [
    ['/healthz', 200],
    ['/readyz', 503],
    ['/', 404],
  ] as const) {
    const answered = await ask(port, { method: 'GET', path }, { 'sec-fetch-site': 'cross-site' });
    assert.equal(answered.status, status, path);
    assert.equal(answered.headers['cross-origin-resource-policy'], undefined);
  }
});

/** Bodies that a route would refuse or wait for: no JSON, too large, and one that stays away. */
const unwanted = {
  malformed: '{',
  large: { length: 9_000_000 },
  'all but one byte away': { length: 500_000, first: '{' },
};

test('gate: where no route is under /api/, the answer is there before the body is read [SR-P1-002]', async (t) => {
  // Whoever waits for a body here waits for as long as a request may last.
  const { port, calls } = await listening(t, { timeLimit: 2000 });
  for (const path of ['/api/none', '/api/op/', '/api/session/proof/more']) {
    for (const method of ['POST', 'PUT']) {
      for (const [what, body] of Object.entries(unwanted)) {
        const headers = { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' };
        const answered = await ask(port, { method, path }, headers, body);
        assert.deepEqual(marked(answered), [404, { error: 'not_found' }], `${method} ${what}`);
      }
    }
  }
  assert.equal(calls.length, 0);
});

test('app: where no route is elsewhere, or there are no sessions, a body is read before the answer [LD-215]', async (t) => {
  const { port: gated } = await listening(t, { timeLimit: 1000 });
  const { port: plain } = await listening(t, { timeLimit: 1000, sessions: null });
  for (const [port, path] of [
    [gated, '/none'],
    [plain, '/none'],
    [plain, '/api/none'],
  ] as const) {
    const post = (body: Parameters<typeof ask>[3]): Promise<Answered> =>
      ask(port, { method: 'POST', path }, { 'content-type': 'application/json' }, body);
    const bad = { error: 'bad_request' };
    for (const [body, status, said] of [
      ['{}', 404, { error: 'not_found' }],
      [unwanted.malformed, 400, bad],
      [unwanted.large, 413, bad],
    ] as const) {
      const answered = await post(body);
      assert.deepEqual([answered.status, answered.said], [status, said], path);
      assert.equal(answered.headers['cross-origin-resource-policy'], undefined);
      assert.equal(answered.headers['cache-control'], undefined);
    }
    assert.equal((await post(unwanted['all but one byte away'])).status, 408, path);
  }
});

test('gate: a failure under /api/ has the two headers, wherever its route stands [SR-P1-002]', async (t) => {
  const { app, lines } = made();
  for (const path of ['/api/careless', '/careless']) {
    app.get(path, () => {
      throw new Error('invented');
    });
  }
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const { port } = app.server.address() as AddressInfo;
  const under = await ask(port, { method: 'GET', path: '/api/careless' }, {});
  const [status, said] = marked(under);
  assert.deepEqual([status, (said as { error: string }).error], [500, 'internal']);
  const elsewhere = await ask(port, { method: 'GET', path: '/careless' }, {});
  assert.equal(elsewhere.status, 500);
  assert.equal(elsewhere.headers['cross-origin-resource-policy'], undefined);
  assert.equal(lines.filter((line) => line.includes('error.unhandled')).length, 2);
});

test('gate: a sign-out that was done clears the cookie, and nothing else touches it [FR-P1-024]', async (t) => {
  const answers: [name: string, result: Result, isCleared: boolean][] = [
    ['session.sign_out', { answer: 'ok', output: { outcome: 'ended' } }, true],
    ['session.sign_out', { answer: 'refused' }, false],
    ['session.sign_out', { answer: 'signed_out' }, false],
    ['session.sign_out', { answer: 'failed' }, false],
    ['session.end_own', { answer: 'ok', output: { outcome: 'ended' } }, false],
    ['session.sign_outs', { answer: 'ok', output: {} }, false],
  ];
  for (const [name, result, isCleared] of answers) {
    const { port } = await listening(t, {}, result);
    const headers = { ...right, 'content-type': 'application/json' };
    const answered = await ask(port, { method: 'POST', path: `/api/op/${name}` }, headers, '{}');
    assert.deepEqual(
      answered.headers['set-cookie'],
      isCleared ? ['__Host-sid=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0'] : undefined,
      `${name} ${result.answer}`,
    );
  }
});

test('address: a forwarded address counts as far as our own proxies reach, and only from one of them [SR-P1-002]', async () => {
  const client = '203.0.113.7';
  const outer = '198.51.100.9';
  const forged = '192.0.2.66';
  const proxy = '172.18.0.2';
  const cases: [hops: 0 | 1 | 2 | 3, peer: string, forwarded: string, wanted: string | null][] = [
    // Without a proxy nobody is believed.
    ...[proxy, '127.0.0.1', outer].map((peer): [0, string, string, string] => [
      0,
      peer,
      `${forged}, ${client}`,
      peer,
    ]),
    [1, proxy, client, client],
    [1, proxy, `${forged}, ${client}`, client],
    [2, proxy, `${client}, ${outer}`, client],
    [2, proxy, `${forged}, ${client}, ${outer}`, client],
    [3, proxy, `${forged}, ${client}, ${outer}, ${outer}`, client],
    [1, proxy, '', proxy],
    // Every network that a proxy of ours can be on, and the first and the last address of one.
    ...['10.1.2.3', '192.168.0.1', '127.0.0.1', '172.16.0.0', '172.31.255.255'].map(
      (peer): [1, string, string, string] => [1, peer, client, client],
    ),
    ...['::1', 'fd00::2', '::ffff:172.18.0.2'].map((peer): [1, string, string, string] => [
      1,
      peer,
      client,
      client,
    ]),
    // One who is on none of them is no proxy of ours, whatever it says.
    ...[outer, '172.15.255.255', '172.32.0.0', '11.0.0.1', '2001:db8::9', '::ffff:8.8.8.8'].flatMap(
      (peer): [1 | 2, string, string, string][] => [
        [1, peer, client, peer],
        [2, peer, `${client}, ${outer}`, peer],
      ],
    ),
    // As without a proxy: what is no address, or has a zone, is not written.
    [1, proxy, 'unknown', null],
    [1, proxy, 'fe80::1%eth0', null],
    [1, proxy, '2001:db8::7', '2001:db8::7'],
  ];
  for (const [proxyHops, remoteAddress, forwarded, wanted] of cases) {
    const { app, calls } = made({ proxyHops });
    await app.inject({
      method: 'POST',
      url: '/api/op/sample.any',
      remoteAddress,
      headers: {
        'sec-fetch-site': 'same-origin',
        cookie,
        'x-request-proof': proof,
        'content-type': 'application/json',
        'x-forwarded-for': forwarded,
      },
      payload: '{}',
    });
    const what = `${String(proxyHops)} ${remoteAddress} ${forwarded}`;
    assert.equal(calls.length, 1, what);
    assert.equal(calls[0]?.origin?.sourceAddress ?? null, wanted, what);
  }
});

test('address: a caller who is gone has none, and what is forwarded in its name is not taken [SR-P1-002]', async () => {
  const { app, calls } = made({ proxyHops: 1 });
  app.addHook('onRequest', (request, _reply, done) => {
    // As of a connection that is over.
    Object.defineProperty(request.raw.socket, 'remoteAddress', { value: undefined });
    done();
  });
  const { statusCode } = await app.inject({
    method: 'POST',
    url: '/api/op/sample.any',
    headers: {
      'sec-fetch-site': 'same-origin',
      cookie,
      'x-request-proof': proof,
      'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.7',
    },
    payload: '{}',
  });
  assert.deepEqual([statusCode, calls.map(({ origin }) => origin)], [200, [undefined]]);
});

test('logs: no token, proof, cookie or byte of the secret is written, whatever was refused [NFR-SEC-03]', async (t) => {
  const { port, lines } = await listening(t);
  const other = 'crumb-of-another-kind';
  const sent = {
    ...right,
    cookie: `${cookie}; other=${other}`,
    'content-type': 'application/json',
  };
  for (const headers of [
    sent,
    { ...sent, 'sec-fetch-site': 'cross-site' },
    { ...sent, 'x-request-proof': `${proof}A` },
    { ...sent, cookie: `${cookie}; ${cookie}; ${other}` },
  ]) {
    for (const route of everyRoute) {
      await ask(port, route, headers, route.method === 'GET' ? '' : '{');
    }
  }
  assert.equal(lines.length, 16);
  const hash = createHash('sha256').update(token).digest('hex');
  for (const kept of [token, proof, other, '__Host-sid', bytes, hash, ticket]) {
    assert.equal(lines.join('\n').includes(kept), false);
  }
});

// The server of the product as a process, with a database behind it.

const folder = mkdtempSync(join(tmpdir(), 'rcm-session-gate-'));
const secretFile = join(folder, 'proof.secret');
writeFileSync(secretFile, bytes, { mode: 0o400 });
const gated = { RCM_ORIGIN: ours, RCM_PROOF_SECRET_FILE: secretFile };
/** Where no database is. */
const nowhere = 'postgres://rcm_application@127.0.0.1:1/rcm';
const server = startServer();
let database: string;
let pooler: Pooler;
before(async () => {
  database = await productDatabase(server);
  server.sql(
    database,
    `${fixture}
     INSERT INTO identity.permission_key (name, permission_group) VALUES ('user.session.end', 'administration');
     INSERT INTO identity.permission
       (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
     VALUES ('user.session.end', 'invented', 'administration', 'C3', 'role_only', 'firm', false, 'r1', 'in_force');`,
  );
  const registry = catalogue(operations, actions);
  assert.ok(registry.ok);
  await bringRows(server, database, rows(registry));
  pooler = await productPooler(server);
});
after(() => {
  server.stop();
  rmSync(folder, { recursive: true, force: true });
});

const list = { method: 'POST', path: '/api/op/session.list_own' };
const signOut = { method: 'POST', path: '/api/op/session.sign_out' };
/** What a page of ours sends in a session of the database: its cookie, and the proof it got. */
async function pageOf(port: number, who: string): Promise<Headers> {
  const own = { 'sec-fetch-site': 'same-origin', cookie: `__Host-sid=${sessionOf(who)}` };
  const { said } = await ask(port, { method: 'GET', path: proofPath }, own);
  return { ...own, 'x-request-proof': String(said?.proof), 'content-type': 'application/json' };
}

test('server: a person is let in by the cookie of their session, and signed out by it [FR-P1-020, FR-P1-024, SR-P1-002]', async (t) => {
  const { port, stop } = await runServer(t, {
    RCM_DATABASE_URL: pooler.url(database, 'rcm_application'),
    RCM_PROXY_HOPS: '2',
    ...gated,
    ...resolvedBy(pooler.url(database, 'rcm_resolve')),
  });
  const page = await pageOf(port, 'worker');
  const listed = await ask(port, list, page, '{}');
  assert.equal(marked(listed)[0], 200);
  assert.equal(listed.said?.answer, 'ok');
  assert.equal(listed.headers['set-cookie'], undefined);
  const unproven = await ask(port, list, { ...page, 'x-request-proof': null }, '{}');
  assert.deepEqual(marked(unproven), [403, stale]);
  // A session that the database does not know passes the gate, and the resolver refuses it.
  const nobody = await pageOf(port, 'nobody');
  assert.deepEqual(marked(await ask(port, list, nobody, '{}')), [401, signedOut]);

  // A sign-out without its key is none, and leaves the cookie where it is.
  const unkeyed = await ask(port, signOut, page, '{}');
  assert.deepEqual([unkeyed.status, unkeyed.said?.answer], [400, 'key_missing']);
  assert.equal(unkeyed.headers['set-cookie'], undefined);
  const forwarded = { 'x-forwarded-for': '192.0.2.66, 203.0.113.7, 198.51.100.9' };
  const keyed = { ...page, ...forwarded, 'idempotency-key': randomUUID() };
  const ended = await ask(port, signOut, keyed, '{}');
  assert.deepEqual(marked(ended), [200, { answer: 'ok', output: { outcome: 'ended' } }]);
  assert.deepEqual(ended.headers['set-cookie'], [
    '__Host-sid=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0',
  ]);
  const address = server.sql(
    database,
    `SELECT host(source_address) FROM audit.event WHERE action = 'session.signed_out' AND outcome = 'done'`,
  );
  assert.equal(address, '203.0.113.7');
  // The gate knows no session: it lets this one pass, and the resolver learns that it ended.
  assert.deepEqual(marked(await ask(port, list, page, '{}')), [401, signedOut]);

  const { output } = await stop();
  for (const kept of [sessionOf('worker'), String(page['x-request-proof']), '__Host-', bytes]) {
    assert.equal(output.includes(kept), false);
  }
});

test('server: without the two settings every call is signed out, whatever cookie it has [LD-215]', async (t) => {
  for (const env of [{}, { RCM_ORIGIN: '', RCM_PROOF_SECRET_FILE: '' }]) {
    const { port } = await runServer(t, {
      RCM_DATABASE_URL: pooler.url(database, 'rcm_application'),
      ...env,
    });
    const page = { ...right, cookie: `__Host-sid=${sessionOf('visitor')}` };
    for (const headers of [page, { ...page, 'sec-fetch-site': 'cross-site' }, {}]) {
      const { status, said } = await ask(port, list, headers, '{}');
      assert.deepEqual([status, said], [401, signedOut]);
    }
    const answered = await ask(port, { method: 'GET', path: proofPath }, page);
    assert.deepEqual([answered.status, answered.said], [404, { error: 'not_found' }]);
  }
});

test('server: a proof is given while the database is down [SR-P1-002]', async (t) => {
  const { port } = await runServer(t, {
    RCM_DATABASE_URL: nowhere,
    ...gated,
    ...resolvedBy(nowhere),
  });
  const headers = { 'sec-fetch-site': 'same-origin', cookie };
  const answered = await ask(port, { method: 'GET', path: proofPath }, headers);
  assert.deepEqual(marked(answered), [200, { proof }]);
  const called = await ask(port, list, { ...right, 'content-type': 'application/json' }, '{}');
  assert.deepEqual([marked(called)[0], called.said?.answer], [503, 'busy']);
});

test('server: one that a test tells who calls has no gate, whatever its environment says [LD-215]', async (t) => {
  const { port } = await runServer(t, {
    RCM_DATABASE_URL: pooler.url(database, 'rcm_application'),
    TEST_OPERATIONS: 'product',
    ...gated,
    RCM_RESOLVE_DATABASE_URL: resolvedBy(nowhere).RCM_RESOLVE_DATABASE_URL ?? '',
  });
  const asked = { 'x-sample-token': sessionOf('visitor'), 'content-type': 'application/json' };
  assert.equal((await ask(port, list, asked, '{}')).said?.answer, 'ok');
  const page = { ...right, cookie: `__Host-sid=${sessionOf('visitor')}` };
  assert.deepEqual((await ask(port, list, page, '{}')).said, signedOut);
  assert.equal((await ask(port, { method: 'GET', path: proofPath }, page)).status, 404);
});

test('server: the secret is read once, and a new one is taken at the next start [LD-215]', async (t) => {
  const path = join(folder, 'replaced.secret');
  writeFileSync(path, bytes, { mode: 0o600 });
  const env = {
    ...{ RCM_DATABASE_URL: nowhere, RCM_ORIGIN: ours, RCM_PROOF_SECRET_FILE: path },
    ...resolvedBy(nowhere),
  };
  const proofFrom = async ({ port }: { port: number }): Promise<unknown> => {
    const headers = { 'sec-fetch-site': 'same-origin', cookie };
    return (await ask(port, { method: 'GET', path: proofPath }, headers)).said?.proof;
  };
  const first = await runServer(t, env);
  assert.equal(await proofFrom(first), proof);
  writeFileSync(path, 'z'.repeat(32));
  assert.equal(await proofFrom(first), proof);
  assert.notEqual(await proofFrom(await runServer(t, env)), proof);
});
