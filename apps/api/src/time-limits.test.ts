import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createLogger } from '@rcm/logger';
import type { FastifyInstance } from 'fastify';
import { createApp, type AppOptions } from './app.ts';

/** What every test gives it, in milliseconds, and the longest an end may take on top. */
const limit = 1000;
const late = 1000;

const quiet = createLogger({ service: 'api', build: 'dev' }, () => undefined);
/** An app that knows whoever sends a token, and says yes to all. */
async function listening(t: TestContext, more: AppOptions = {}): Promise<FastifyInstance> {
  const app = createApp(quiet, 'dev', {
    operations: {
      dispatch: () => Promise.resolve({ answer: 'ok', output: {} }),
      tokenOf: ({ headers }) => headers['x-sample-token']?.toString(),
    },
    timeLimit: limit,
    ...more,
  });
  t.after(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  return app;
}

/** Sends a text at once and then a letter at a time, and says what came and how long it took. */
async function held(
  app: FastifyInstance,
  text: string,
  isDripping: boolean,
): Promise<{ said: string; took: number }> {
  const socket = connect((app.server.address() as AddressInfo).port, '127.0.0.1');
  let said = '';
  socket.on('data', (chunk) => (said += chunk.toString()));
  // It is cut while it writes.
  socket.on('error', () => undefined);
  await once(socket, 'connect');
  const started = performance.now();
  if (text !== '') socket.write(text);
  const drip = setInterval(() => isDripping && socket.write('a'), limit / 20);
  const forever = setTimeout(() => socket.destroy(), limit * 6);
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
  const app = await listening(t);
  const signedIn = 'X-Sample-Token: a token';
  const many = 20;
  const shapes: [text: string, isDripping: boolean, said: RegExp, atMost: number][] = [
    // It is answered from its headers, and nobody waits for the rest.
    [call(), true, /^HTTP\/1\.1 401 .*\r\nconnection: close\r\n/s, limit / 2],
    [call(), false, /^HTTP\/1\.1 401 .*\r\nconnection: close\r\n/s, limit / 2],
    [`${head('/none', 'Content-Length: 1000')}\r\n\r\n`, true, /^HTTP\/1\.1 404 /, limit / 2],
    // The body is waited for, and the headers for half as long.
    [call(signedIn), true, /^(?:HTTP\/1\.1 408 |$)/, limit + late],
    [call(signedIn), false, /^(?:HTTP\/1\.1 408 |$)/, limit + late],
    [head('/api/op/a.b', 'X-Slow: '), true, /^HTTP\/1\.1 408 /, limit / 2 + late / 2],
    ['', false, /^(?:HTTP\/1\.1 408 |$)/, limit / 2 + late / 2],
  ];
  const holding = shapes.map(async ([text, isDripping, said, atMost], at) => {
    const all = await Promise.all(Array.from({ length: many }, () => held(app, text, isDripping)));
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
  assert.ok(took < limit);
});
