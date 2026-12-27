import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createLogger } from '@rcm/logger';
import type { FastifyInstance } from 'fastify';
import { createApp, type AppOptions } from './app.ts';

/** What a test gives it, in milliseconds, and the longest an end may take on top. */
const limit = 1000;
const late = 1000;
/**
 * What a test gives it that tells an answer at once from one at a limit: the shortest limit,
 * that of the headers, is half of this, many times what a busy machine takes for an answer.
 */
const farLimit = 8000;

const lines: string[] = [];
const log = createLogger({ service: 'api', build: 'dev' }, (line) => void lines.push(line));
/** An app that knows whoever sends a token, and says yes to all. */
async function listening(
  t: TestContext,
  more: AppOptions = {},
  addRoutes: (app: FastifyInstance) => void = () => undefined,
): Promise<FastifyInstance> {
  const app = createApp(log, 'dev', {
    operations: {
      dispatch: () => Promise.resolve({ answer: 'ok', output: {} }),
      tokenOf: ({ headers }) => headers['x-sample-token']?.toString(),
    },
    timeLimit: limit,
    ...more,
  });
  t.after(() => app.close());
  addRoutes(app);
  await app.listen({ host: '127.0.0.1', port: 0 });
  return app;
}

/**
 * Sends a text at once and then a letter at a time, and says what came and how long it took.
 * It gives up long after the limit of the server.
 */
async function held(
  app: FastifyInstance,
  text: string,
  isDripping: boolean,
  timeLimit = limit,
): Promise<{ said: string; took: number }> {
  const socket = connect((app.server.address() as AddressInfo).port, '127.0.0.1');
  let said = '';
  socket.on('data', (chunk) => (said += chunk.toString()));
  // It is cut while it writes.
  socket.on('error', () => undefined);
  await once(socket, 'connect');
  const started = performance.now();
  if (text !== '') socket.write(text);
  const drip = setInterval(() => isDripping && socket.write('a'), 50);
  const forever = setTimeout(() => socket.destroy(), timeLimit * 6);
  await new Promise((resolve) => socket.once('close', resolve));
  clearInterval(drip);
  clearTimeout(forever);
  return { said, took: performance.now() - started };
}

const head = (path: string, ...lines: string[]): string =>
  [`POST ${path} HTTP/1.1`, 'Host: a', ...lines].join('\r\n');
const call = (...lines: string[]): string =>
  `${head('/api/op/a.b', 'Content-Type: application/json', 'Content-Length: 1000', ...lines)}\r\n\r\n`;

test('api: a request that does not come to its end is ended [NFR-AVL]', async (t) => {
  const app = await listening(t, { timeLimit: farLimit });
  const signedIn = 'X-Sample-Token: a token';
  const many = 20;
  // Each has to end before the next limit could have ended it.
  const atOnce = farLimit / 2;
  const byHeaders = farLimit;
  const byRequest = farLimit * 2;
  const shapes: [text: string, isDripping: boolean, said: RegExp, atMost: number][] = [
    // It is answered from its headers, and nobody waits for the rest.
    [call(), true, /^HTTP\/1\.1 401 .*\r\nconnection: close\r\n/s, atOnce],
    [call(), false, /^HTTP\/1\.1 401 .*\r\nconnection: close\r\n/s, atOnce],
    [
      `${head('/api/op/a.b', 'Transfer-Encoding: chunked')}\r\n\r\n1000\r\n`,
      true,
      /^HTTP\/1\.1 401 .*\r\nconnection: close\r\n/s,
      atOnce,
    ],
    [`${head('/none', 'Content-Length: 1000')}\r\n\r\n`, true, /^HTTP\/1\.1 404 /, atOnce],
    [`${head('/%zz', 'Content-Length: 1000')}\r\n\r\n`, true, /^HTTP\/1\.1 404 /, atOnce],
    // The body is waited for, and the headers for half as long.
    [call(signedIn), true, /^(?:HTTP\/1\.1 408 |$)/, byRequest],
    [call(signedIn), false, /^(?:HTTP\/1\.1 408 |$)/, byRequest],
    [head('/api/op/a.b', 'X-Slow: '), true, /^HTTP\/1\.1 408 /, byHeaders],
    ['', false, /^(?:HTTP\/1\.1 408 |$)/, byHeaders],
  ];
  const holding = shapes.map(async ([text, isDripping, said, atMost], at) => {
    const all = await Promise.all(
      Array.from({ length: many }, () => held(app, text, isDripping, farLimit)),
    );
    for (const one of all) {
      assert.match(one.said, said, `shape ${String(at)}`);
      assert.ok(one.took < atMost, `shape ${String(at)} took ${String(one.took)} ms`);
    }
  });

  // Others are served meanwhile.
  const { port } = app.server.address() as AddressInfo;
  for (let turn = 0; turn < 10; turn += 1) {
    const answer = await fetch(`http://127.0.0.1:${String(port)}/api/op/a.b`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sample-token': 'a token' },
      body: '{}',
    });
    assert.deepEqual([answer.status, await answer.text()], [200, '{"answer":"ok","output":{}}']);
    // One whose request was read to its end is kept for the next.
    assert.equal(answer.headers.get('connection'), 'keep-alive');
  }
  await Promise.all(holding);
});

test('api: a connection is kept for a next request, and not for ever [NFR-AVL]', async (t) => {
  const app = await listening(t);
  for (const text of [
    'GET /healthz HTTP/1.1\r\nHost: a\r\n\r\n',
    `${head('/api/op/a.b', 'Content-Length: 0')}\r\n\r\n`,
  ]) {
    const { said, took } = await held(app, text, false);
    assert.match(said, /\r\nconnection: keep-alive\r\n/i);
    assert.ok(took > limit - 100 && took < limit + 2 * late, `it took ${String(took)} ms`);
  }
});

test('api: a request has ten seconds unless a test says otherwise [NFR-AVL]', async (t) => {
  const app = await listening(t, { timeLimit: undefined });
  const { requestTimeout, headersTimeout, keepAliveTimeout } = app.server;
  assert.deepEqual([requestTimeout, headersTimeout, keepAliveTimeout], [10_000, 5000, 10_000]);
  const { said, took } = await held(app, call(), true);
  assert.match(said, /^HTTP\/1\.1 401 /);
  assert.ok(took < headersTimeout, `it took ${String(took)} ms`);
});

test('api: a request that its caller cuts is no failure of ours [NFR-AVL]', async (t) => {
  const app = await listening(t, {}, (own) => {
    // An error of our own that looks the same, as of a service that we ask.
    own.post('/ours', () =>
      Promise.reject(Object.assign(new Error('reset'), { code: 'ECONNRESET', statusCode: 400 })),
    );
  });
  const { port } = app.server.address() as AddressInfo;
  const from = lines.length;
  const said = (code: string): Record<string, unknown>[] =>
    lines
      .slice(from)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.code === code);

  const cuts = 5;
  for (let turn = 0; turn < cuts; turn += 1) {
    const socket = connect(port, '127.0.0.1');
    socket.write(`${call('X-Sample-Token: a token')}{"a":`);
    // The body is being read, and then the connection is gone: ended in order, or reset.
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (turn % 2 === 0) socket.destroy();
    else socket.resetAndDestroy();
  }
  const deadline = Date.now() + 5000;
  while ((await promisify(app.server.getConnections.bind(app.server))()) > 0) {
    assert.ok(Date.now() < deadline, 'a connection is still there');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // Fastify tells of an answer that was sent, and none could be.
  assert.deepEqual(lines.slice(from), []);

  const answer = await fetch(`http://127.0.0.1:${String(port)}/ours`, { method: 'POST' });
  assert.equal(answer.status, 500);
  assert.equal(said('error.unhandled').length, 1);
});
