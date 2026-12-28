import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { startServer } from '@rcm/test-db';
import { benchOf, formsOf, type Bench } from './test-support/bench.ts';
import { workshop } from './test-support/certificates.ts';
import { run, until } from './test-support/run-program.ts';

const server = startServer();
const benches: Bench[] = [];
const shop = workshop();
after(async () => {
  shop.remove();
  for (const bench of benches) await bench.end();
  server.stop();
});
const newBench = async (): Promise<Bench> => {
  const bench = await benchOf(server);
  benches.push(bench);
  return bench;
};
const program = join(import.meta.dirname, 'test-support/program.ts');
let files = 0;

/** Runs the command, and gives its status and all it wrote. */
async function init(
  t: TestContext,
  bench: Bench,
  root: Uint8Array = bench.rootBytes,
  more: Record<string, string> = {},
): Promise<[number | string | null, string]> {
  files += 1;
  const text = `1 ${Buffer.from(root).toString('hex')}\n`;
  const { ended, output } = run(
    t,
    {
      RCM_KEYS_DATABASE_URL:
        'postgres://rcm_key_service@pooler:6432/rcm_keys' +
        '?sslmode=verify-full&sslrootcert=/dev/null&sslcert=/dev/null&sslkey=/dev/null',
      RCM_KEYS_ROOT_FILE: shop.write(`root-${String(files)}`, text),
      TEST_KEYS_DATABASE: bench.url,
      ...more,
    },
    [program, 'init'],
  );
  const status = await ended;
  for (const form of [root, bench.rootBytes].flatMap(formsOf)) assert.ok(!output().includes(form));
  return [status, output()];
}
const rows = (bench: Bench): string =>
  bench.sql('SELECT count(*) FROM keys.wrapping_key') +
  bench.sql('SELECT count(*) FROM keys.leaf_key');

test('key init: the key of the platform is made once, by two at once too [LD-187]', async (t) => {
  const bench = await newBench();
  assert.deepEqual(await init(t, bench), [0, 'init: made\n']);
  assert.ok((await bench.store.platformHashKeys()).ok, 'it opens under the root of the file');
  assert.deepEqual(await init(t, bench), [0, 'init: there already\n']);
  assert.equal(rows(bench), '11');

  const other = await newBench();
  const both = await Promise.all([init(t, other), init(t, other)]);
  assert.deepEqual(both.sort(), [
    [0, 'init: made\n'],
    [0, 'init: there already\n'],
  ]);
  assert.equal(rows(other), '11');
});

test('key init: another root than that of the key which is there is refused, and nothing is changed [LD-187]', async (t) => {
  const bench = await newBench();
  assert.equal((await init(t, bench))[0], 0);
  const before = bench.wrapped();
  assert.deepEqual(await init(t, bench, randomBytes(32)), [
    3,
    'init: this root does not open the key that is there\n',
  ]);
  assert.deepEqual(bench.wrapped(), before);
});

test('key init: without its database, its file or a setting it makes nothing and says why [LD-187]', async (t) => {
  const bench = await newBench();
  bench.stop();
  assert.deepEqual(await init(t, bench), [3, 'init: the database did not answer\n']);
  bench.start();
  assert.deepEqual(await init(t, bench, undefined, { RCM_KEYS_ROOT_FILE: '/nowhere/root' }), [
    2,
    'init: the root file is not right: absent\n',
  ]);
  assert.deepEqual(await init(t, bench, undefined, { RCM_KEYS_ROOT_FILE: 'Seeded' }), [
    1,
    'init: set RCM_KEYS_ROOT_FILE to the whole path of a file\n',
  ]);
  assert.equal(rows(bench), '00');
  // The program itself: it takes its settings from the environment.
  const { ended, output } = run(t, {}, [join(import.meta.dirname, 'init.ts')]);
  assert.equal(await ended, 1);
  assert.match(output(), /^init: set RCM_KEYS_DATABASE_URL to [^\n]*\n$/);
});

test('key init: told to stop it ends, and a mistake of ours is one line without a stack [LD-187]', async (t) => {
  // A database that takes the connection and says nothing.
  const open = new Set<Socket>();
  const silent = createServer((socket) => open.add(socket.on('error', () => undefined)));
  silent.listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => {
    for (const socket of open) socket.destroy();
    silent.close();
  });
  const { port } = silent.address() as AddressInfo;
  const env = {
    RCM_KEYS_DATABASE_URL:
      `postgres://rcm_key_service@127.0.0.1:${String(port)}/rcm_keys` +
      '?sslmode=verify-full&sslrootcert=/dev/null&sslcert=/dev/null&sslkey=/dev/null',
    RCM_KEYS_ROOT_FILE: shop.write('of-silent', `1 ${randomBytes(32).toString('hex')}\n`),
  };
  const init = join(import.meta.dirname, 'init.ts');
  for (const [signal, status] of [
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ] as const) {
    const before = open.size;
    const { signal: tell, ended, output } = run(t, env, [init]);
    await until('it is connected', () => open.size > before);
    tell(signal);
    assert.deepEqual([await ended, output()], [status, '']);
  }
  const fault = 'setTimeout(() => { throw new Error("Seeded") }, 500)';
  const words = ['--import', `data:text/javascript,${encodeURIComponent(fault)}`, init];
  const { ended, output } = run(t, env, words);
  assert.deepEqual([await ended, output()], [1, 'init: it failed by a mistake of ours\n']);
});
