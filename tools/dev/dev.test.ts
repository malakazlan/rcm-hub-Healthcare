import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { runTogether, type Result } from './run-together.ts';

const root = resolve(import.meta.dirname, '../..');
const forever = 'setInterval(() => undefined, 1000);';

test('dev: one command starts both programs and stops both [08 row 1]', async (t) => {
  const [apiPort, webPort] = [await freePort(), await freePort()];
  const dev = spawn(process.execPath, [join(root, 'tools/dev/main.ts')], {
    env: { ...process.env, PORT: String(apiPort), WEB_PORT: String(webPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  dev.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  dev.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const ended = once(dev, 'close') as Promise<[number | null]>;
  const processOf = (name: string): number =>
    Number(new RegExp(`^${name} +\\| process (\\d+)$`, 'm').exec(output)?.[1]);
  t.after(() => {
    for (const name of ['api', 'web']) {
      try {
        process.kill(processOf(name));
      } catch {
        // It has ended, as it should.
      }
    }
    dev.kill();
  });

  const web = `http://127.0.0.1:${String(webPort)}`;
  const health = await answerOf(`${web}/api/healthz`, () => output);
  assert.deepEqual(await health.json(), { status: 'ok', build: 'dev' });
  assert.match(await (await fetch(web)).text(), /<title>Billing desk<\/title>/);
  assert.match(output, /^seed +\| \{.*"code":"seed\.done","count":0\}$/m);
  assert.match(output, /^api +\| \{.*"code":"service\.start"\}$/m);

  process.kill(processOf('api'));
  await ended;
  for (const name of ['api', 'web']) {
    assert.throws(() => process.kill(processOf(name), 0), { code: 'ESRCH' }, `${name} still runs`);
  }
});

test('dev: the first failure gives the status, and a stop signal ends every program', async () => {
  const run = async (
    codes: Record<string, string>,
    act: (signals: EventEmitter) => void = () => undefined,
  ): Promise<Result & { output: string }> => {
    const signals = new EventEmitter();
    let output = '';
    const programs = Object.entries(codes).map(([name, code]) => ({ name, args: ['-e', code] }));
    const result = await runTogether(programs, {
      cwd: root,
      signals,
      write: (line) => {
        output += line;
        if (output.includes('ready')) act(signals);
      },
    });
    assert.equal(signals.eventNames().length, 0, 'it still listens for signals');
    return { ...result, output };
  };

  const failed = await run({ a: 'process.exit(3)', b: forever });
  assert.deepEqual([failed.status, failed.stopped], [3, false]);
  assert.equal((await run({ a: forever, b: 'process.exit(0)' })).status, 0);

  const ready = `console.log('ready'); ${forever}`;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const stopped = await run({ a: forever, b: ready }, (signals) => signals.emit(signal));
    assert.deepEqual([stopped.status, stopped.stopped], [0, true]);
  }

  // Each line has the name of its program, the last one too when it was not finished.
  const { output } = await run({
    long: `process.stdout.write('one\\ntw'); setTimeout(() => process.stdout.write('o\\nend'), 50)`,
  });
  assert.match(output, /^long \| process \d+\nlong \| one\nlong \| two\nlong \| end\n$/);
});

async function answerOf(address: string, output: () => string): Promise<Response> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const response = await fetch(address).catch(() => null);
    if (response?.ok) return response;
    await new Promise((next) => setTimeout(next, 100));
  }
  throw new Error(`${address} does not answer: ${output()}`);
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}
