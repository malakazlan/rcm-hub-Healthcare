import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLogger } from '@rcm/logger';
import { createApp } from './app.ts';
import { listen } from './serve.ts';
import { runServer } from './test-support/run-server.ts';

const main = join(import.meta.dirname, 'main.ts');

test('api: it listens on the local address only', async (t) => {
  const app = createApp(
    createLogger({ service: 'api', build: 'dev' }, () => undefined),
    'dev',
  );
  t.after(() => app.close());
  await listen(app, 0);
  assert.deepEqual(
    app.addresses().map((bound) => (typeof bound === 'string' ? bound : bound.address)),
    ['127.0.0.1'],
  );
});

test('api: its start and stop are logged, and a stop signal closes it first', async (t) => {
  const server = await runServer(t);
  const health = await fetch(`${server.address}/healthz`);
  assert.deepEqual(await health.json(), { status: 'ok', build: 'abc1234' });

  const { status, output } = await server.stop();
  assert.equal(status, 0, output);
  const codes = output
    .trimEnd()
    .split('\n')
    .map((line) => (JSON.parse(line) as { code: string }).code);
  // The request that was open when the signal came is answered before the end.
  assert.deepEqual(codes, ['service.start', 'request.done', 'request.done', 'service.stop']);
});

test('api: a port that cannot be used ends it with a code that says so', async (t) => {
  const holder = createServer().listen(0, '127.0.0.1');
  t.after(() => holder.close());
  await once(holder, 'listening');
  const taken = String((holder.address() as AddressInfo).port);

  for (const [port, code] of [
    ['http', 'port.invalid'],
    ['', 'port.invalid'],
    ['65536', 'port.invalid'],
    [taken, 'port.taken'],
  ] as const) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [main], {
      env: { ...process.env, PORT: port },
      encoding: 'utf8',
      // A server that starts after all would run for ever.
      timeout: 20_000,
    });
    assert.deepEqual([status, stderr], [1, ''], port);
    const { error } = JSON.parse(stdout.split('\n')[0] ?? '') as { error: { code: string } };
    assert.equal(error.code, code);
  }
});
