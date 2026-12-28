import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLogger } from '@rcm/logger';
import { createApp } from './app.ts';
import { listen } from './serve.ts';
import { freePort, runServer } from './test-support/run-server.ts';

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

test('api: it listens where it is told to, on every address too [NFR-OPS]', async (t) => {
  for (const host of ['0.0.0.0', '::']) {
    const app = createApp(
      createLogger({ service: 'api', build: 'dev' }, () => undefined),
      'dev',
    );
    t.after(() => app.close());
    try {
      await listen(app, 0, host);
    } catch (error) {
      // Only a computer without IPv6 may refuse, and only that address.
      const found = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []);
      assert.equal(found.filter(({ family }) => family === 'IPv6').length, 0);
      assert.deepEqual([(error as NodeJS.ErrnoException).code, host], ['listen.failed', '::']);
      continue;
    }
    const bound = app.server.address();
    assert.ok(typeof bound === 'object' && bound !== null);
    assert.equal(bound.address, host);
  }

  // The setting reaches it: the default would not be found at this address.
  const server = await runServer(t, { LISTEN_HOST: '0.0.0.0' });
  const health = await fetch(`${server.address.replace('127.0.0.1', '127.0.0.2')}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await server.stop()).status, 0);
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

  for (const [port, code, host] of [
    ['http', 'setting.port', '127.0.0.1'],
    ['', 'setting.port', '127.0.0.1'],
    ['65536', 'setting.port', '127.0.0.1'],
    [taken, 'port.taken', '127.0.0.1'],
    // An address for documents, which no computer has.
    [String(await freePort()), 'listen.failed', '192.0.2.1'],
  ] as const) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [main], {
      env: { ...process.env, PORT: port, LISTEN_HOST: host },
      encoding: 'utf8',
      // A server that starts after all would run for ever.
      timeout: 20_000,
    });
    assert.deepEqual([status, stderr], [1, ''], port);
    const { error } = JSON.parse(stdout.split('\n')[0] ?? '') as { error: { code: string } };
    assert.equal(error.code, code);
  }
});

test('api: a stop signal is heard all the time, and by one listener [NFR-AVL]', async (t) => {
  const telling = `
    process.on('removeListener', (name) => {
      if (name.startsWith('SIG')) console.log('removed ' + name + ', left ' + process.listenerCount(name));
    });`;
  const words = ['--import', `data:text/javascript,${encodeURIComponent(telling)}`, main];
  const env = { ...process.env, PORT: String(await freePort()) };
  const child = spawn(process.execPath, words, { env, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    output += text;
    if (text.includes('"service.start"')) child.kill('SIGTERM');
  });
  await once(child, 'close');
  assert.equal(child.exitCode, 0, output);
  const [first, second, ...lines] = output.trimEnd().split('\n');
  // What listens now was there before the other went.
  assert.deepEqual([first, second], ['removed SIGTERM, left 1', 'removed SIGINT, left 1']);
  const codes = lines.map((line) => (JSON.parse(line) as { code: string }).code);
  assert.deepEqual(codes, ['service.start', 'service.stop']);
});
