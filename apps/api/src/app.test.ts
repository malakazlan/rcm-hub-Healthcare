import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLogger } from '@rcm/logger';
import type { FastifyInstance } from 'fastify';
import { createApp } from './app.ts';

type Line = Record<string, unknown>;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sent = ['sent', 'by', 'the', 'caller'].join('-');

/** The application with a route that fails, and the lines it logged. */
function captured(): { app: FastifyInstance; lines: () => Line[]; text: () => string } {
  let text = '';
  const log = createLogger({ service: 'api', build: 'dev' }, (line) => (text += line));
  const app = createApp(log, 'dev');
  app.post('/fail/:id', { config: { op: 'sample.fail' } }, (request) => {
    throw Object.assign(new Error(JSON.stringify([request.params, request.body])), {
      statusCode: 404,
    });
  });
  const lines = (): Line[] =>
    text
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Line);
  return { app, lines, text: () => text };
}

test('api: a request is logged by route name, status and time, not by its address [ADR-044]', async () => {
  const { app, lines, text } = captured();
  const headers = { 'request-id': sent, 'x-sample': sent, cookie: sent };
  await app.inject({ url: `/healthz?name=${sent}`, headers });
  await app.inject({ url: `/${sent}`, headers });
  await app.inject({ url: `/%zz${sent}`, headers });
  await app.inject({ method: 'POST', url: `/fail/${sent}`, headers, payload: { sent } });
  await app.inject({
    method: 'POST',
    url: `/fail/${sent}`,
    headers: { 'content-type': 'application/json' },
    payload: `{${sent}`,
  });

  const done = lines().filter((line) => line.code === 'request.done');
  assert.deepEqual(
    done.map((line) => [line.op, line.status]),
    [
      ['health.read', 200],
      ['request.unmatched', 404],
      ['request.unmatched', 404],
      ['sample.fail', 500],
      ['sample.fail', 400],
    ],
  );
  for (const line of done) {
    assert.deepEqual(Object.keys(line).slice(4), ['code', 'op', 'request', 'ms', 'status']);
    assert.match(String(line.request), uuid);
    assert.equal(typeof line.ms, 'number');
  }
  assert.equal(new Set(done.map((line) => line.request)).size, done.length);
  assert.equal(text().includes(sent), false);
});

test('api: an answer says what happened and repeats nothing that was sent', async () => {
  const { app, lines } = captured();
  const health = await app.inject('/healthz');
  assert.deepEqual([health.statusCode, health.json()], [200, { status: 'ok', build: 'dev' }]);

  for (const url of [`/${sent}`, `/%zz${sent}`]) {
    const unknown = await app.inject(url);
    assert.deepEqual([unknown.statusCode, unknown.json()], [404, { error: 'not_found' }]);
  }

  const failed = await app.inject({ method: 'POST', url: `/fail/${sent}`, payload: { sent } });
  const failure = lines().find((line) => line.code === 'error.unhandled');
  assert.ok(failure);
  assert.match(String(failure.request), uuid);
  assert.deepEqual(
    [failed.statusCode, failed.json()],
    [500, { error: 'internal', reference: failure.request }],
  );

  // What the caller got wrong is not a failure of ours.
  const malformed = await app.inject({
    method: 'POST',
    url: '/fail/1',
    headers: { 'content-type': 'application/json' },
    payload: `{${sent}`,
  });
  assert.deepEqual([malformed.statusCode, malformed.json()], [400, { error: 'bad_request' }]);
  assert.equal(lines().filter((line) => line.code === 'error.unhandled').length, 1);
});

test('api: whether it is ready is said in one word, and is no error when it is not [NFR-AVL]', async () => {
  let text = '';
  const log = createLogger({ service: 'api', build: 'dev' }, (line) => (text += line));
  for (const [app, status, said] of [
    [createApp(log, 'dev', { isReady: () => Promise.resolve(true) }), 200, 'ready'],
    [createApp(log, 'dev', { isReady: () => Promise.resolve(false) }), 503, 'unavailable'],
    // Nobody told it of a database.
    [createApp(log, 'dev'), 503, 'unavailable'],
  ] as const) {
    const answer = await app.inject('/readyz');
    assert.deepEqual([answer.statusCode, answer.body], [status, JSON.stringify({ status: said })]);
    assert.equal(answer.headers['cache-control'], 'no-store');
    const line = JSON.parse(text) as Line;
    assert.deepEqual(
      [line.level, line.code, line.op, line.status],
      ['info', 'request.done', 'readiness.read', status],
    );
    text = '';
  }
});
