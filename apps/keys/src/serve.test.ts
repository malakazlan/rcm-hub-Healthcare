import assert from 'node:assert/strict';
import { createSecretKey, randomBytes } from 'node:crypto';
import { chmodSync, chownSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { after, before, test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { protectText, revealText, type DataKeys, type Place as Field } from '@rcm/protected-field';
import { startServer } from '@rcm/test-db';
import { benchOf, firmA, firmB, formsOf, uuid, type Bench } from './test-support/bench.ts';
import { answerOf, ask, head, lineTo, message, type Place } from './test-support/caller.ts';
import { workshop, type Pair } from './test-support/certificates.ts';
import { foundIn } from './test-support/memory.ts';
import { connectionsOf } from './serve.ts';
import { freePort, run, until, type Program } from './test-support/run-program.ts';

const server = startServer();
const benches: Bench[] = [];
const shop = workshop();
after(async () => {
  shop.remove();
  for (const bench of benches) await bench.end();
  server.stop();
});
const authority = shop.authority();
const own = authority.issue('/CN=localhost');
const api = authority.issue('/CN=id.api');
const files = {
  RCM_KEYS_SERVER_CERTIFICATE: shop.write('server.crt', own.cert),
  RCM_KEYS_SERVER_KEY: shop.write('server.key', own.key),
  RCM_KEYS_AUTHORITY: shop.write('authority.crt', authority.cert),
};
/** A file that is there: the database of a test asks for no certificate. */
const there = shop.write('there', '');
const rootText = (key: Uint8Array): string => `1 ${Buffer.from(key).toString('hex')}\n`;

/** A database of the keys whose platform key is made. */
let bench: Bench;
/** One where it is not. */
let empty: Bench;
before(async () => {
  bench = await benchOf(server);
  empty = await benchOf(server);
  benches.push(bench, empty);
  assert.ok((await bench.store.createPlatform()).ok);
});

let roots = 0;
const rootFileOf = (key: Uint8Array): string =>
  shop.write(`root-${String((roots += 1))}`, rootText(key));

const program = join(import.meta.dirname, 'test-support/program.ts');
/** Has a program say how many listen on when one that heard a stop signal is taken away. */
const tellingOfRemoved = `data:text/javascript,${encodeURIComponent(`
  process.on('removeListener', (name) => {
    const code = 'removed ' + name + ', left ' + process.listenerCount(name);
    if (name.startsWith('SIG')) console.log(JSON.stringify({ code }));
  });`)}`;
interface Service extends Program, Place {
  health: string;
}

const environmentOf = (of: Bench, more: Record<string, string> = {}): Record<string, string> => ({
  BUILD: 'abc1234',
  RCM_KEYS_DATABASE_URL:
    'postgres://rcm_key_service@pooler:6432/rcm_keys' +
    `?sslmode=verify-full&sslrootcert=${there}&sslcert=${there}&sslkey=${there}`,
  RCM_KEYS_ROOT_FILE: rootFileOf(of.rootBytes),
  ...files,
  TEST_KEYS_DATABASE: of.url,
  ...more,
});

/** Starts the service, and does not wait for it. */
async function launched(
  t: TestContext,
  of: Bench,
  more: Record<string, string> = {},
  /** Arguments of Node. */
  words: string[] = [],
): Promise<Service> {
  const [port, keyPort] = [await freePort(), await freePort()];
  const env = { ...environmentOf(of), PORT: String(port), RCM_KEYS_PORT: String(keyPort), ...more };
  return {
    ...run(t, env, [...words, program]),
    port: keyPort,
    ca: authority.cert,
    health: `http://127.0.0.1:${String(port)}`,
  };
}
async function started(
  t: TestContext,
  of = bench,
  more = {},
  words: string[] = [],
): Promise<Service> {
  const service = await launched(t, of, more, words);
  await until(
    'the key door is open',
    () => service.isOver() || service.codes().includes('keys.ready'),
  );
  assert.ok(!service.isOver(), service.output());
  return service;
}
const readiness = async ({ health }: Service): Promise<number> =>
  (await fetch(`${health}/readyz`)).status;
const isListening = (place: Place): Promise<boolean> =>
  ask(place, api, {}).then(
    () => true,
    () => false,
  );
const reasonOf = (answer: unknown): string => {
  const { ok, reason } = answer as { ok: boolean; reason?: string };
  return ok ? 'ok' : String(reason);
};
const fetchLeaf = (firm = firmA): object => ({ operation: 'leaf.fetch', firm });
const create = (firm: string): object => ({ operation: 'firm.create', firm });

interface Leaf {
  newest: number;
  keys: { version: number; key: string }[];
}
interface Leaves {
  ok: boolean;
  data: Leaf;
  hash: Leaf;
}

test('key program: a firm is made and its keys are fetched through the door, and they are those of the store [LD-187, ADR-021, SR-P4-047]', async (t) => {
  const service = await started(t);
  const health = await fetch(`${service.health}/healthz`);
  assert.deepEqual([health.status, await health.json()], [200, { status: 'ok', build: 'abc1234' }]);
  assert.equal(await readiness(service), 200);

  // Twice at once: it is made once.
  const made = await Promise.all([1, 2].map(() => ask(service, api, create(firmA))));
  assert.deepEqual(made.map(({ body }) => reasonOf(body)).sort(), ['exists', 'ok']);
  const { status, body } = await ask(service, api, fetchLeaf());
  assert.equal(status, 200);
  const leaves = body as Leaves;
  assert.deepEqual(Object.keys(leaves).sort(), ['data', 'hash', 'id', 'ok']);

  const stored = await bench.store.leafKeys(firmA);
  assert.ok(stored.ok);
  const all: Buffer[] = [];
  for (const kind of ['data', 'hash'] as const) {
    assert.deepEqual([leaves[kind].newest, leaves[kind].keys.length], [1, 1]);
    const [{ version, key } = assert.fail()] = leaves[kind].keys;
    const bytes = Buffer.from(key, 'base64');
    assert.deepEqual([version, bytes.length, bytes.toString('base64')], [1, 32, key]);
    assert.deepEqual(stored[kind].keys(1)?.export(), bytes);
    all.push(bytes);
  }
  // What was protected with the store's own key opens with the bytes that came.
  const field: Field = {
    ...{ firm: firmA, table: 'patients.patient', column: 'family_name' },
    row: uuid('77'),
  };
  const received = createSecretKey(all[0] ?? Buffer.alloc(0));
  const ofCaller: DataKeys = (version) => (version === 1 ? received : undefined);
  const sealed = protectText(stored.data.keys, 1, field, 'Example');
  assert.equal(revealText(ofCaller, field, sealed), 'Example');

  service.signal();
  assert.equal(await service.ended, 0);
  const output = service.output();
  assert.deepEqual(service.codes(), [
    ...['service.start', 'keys.ready', 'keys.make', 'keys.make', 'keys.fetch', 'service.stop'],
  ]);
  for (const form of [...all, bench.rootBytes, ...bench.wrapped()].flatMap(formsOf)) {
    assert.ok(!output.includes(form), 'a key is in the output');
  }
});

test('key program: without the key of the platform it is alive and not ready, until it is made [LD-187]', async (t) => {
  const service = await launched(t, empty);
  await until('it waits', () => service.codes().includes('keys.no_platform'));
  assert.equal((await fetch(`${service.health}/healthz`)).status, 200);
  const unready = await fetch(`${service.health}/readyz`);
  assert.deepEqual([unready.status, await unready.json()], [503, { status: 'unavailable' }]);
  assert.equal(await isListening(service), false);

  assert.ok((await empty.store.createPlatform()).ok);
  await until('it is ready', async () => (await readiness(service)) === 200);
  assert.equal(reasonOf((await ask(service, api, create(firmB))).body), 'ok');
  assert.deepEqual(service.codes().slice(0, 3), [
    'service.start',
    'keys.no_platform',
    'keys.ready',
  ]);
});

test('key program: its health is told on this computer alone, and nothing else is there [LD-187]', async (t) => {
  const service = await started(t);
  const { port } = new URL(service.health);
  const others = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter(({ family, internal }) => family === 'IPv4' && !internal)
    .map(({ address }) => address);
  // Another address of the loopback is one too, and is there on every computer.
  for (const address of [...others, '127.0.0.2']) {
    await assert.rejects(fetch(`http://${address}:${port}/healthz`), address);
  }
  // The key door is at every address.
  for (const address of [...others, '127.0.0.2']) {
    const socket = connect(service.port, address);
    await once(socket, 'connect');
    socket.destroy();
  }
  // Sixteen may be connected, and the next is not answered.
  const many = Array.from({ length: 16 }, () => connect(Number(port), '127.0.0.1'));
  await Promise.all(many.map((socket) => once(socket, 'connect')));
  await pause(100);
  await assert.rejects(fetch(`${service.health}/healthz`));
  for (const socket of many) socket.destroy();
  await pause(100);
  for (const [path, method] of [
    ['/', 'GET'],
    ['/v1', 'POST'],
    ['/healthz', 'POST'],
    ['/readyz?x', 'GET'],
    ['/healthz/', 'GET'],
  ] as const) {
    const answer = await fetch(service.health + path, { method });
    assert.deepEqual([answer.status, await answer.text()], [404, '{"error":"not_found"}'], path);
  }
});

test('key program: a database that is away makes it unready after ten seconds, and is found again [LD-187]', async (t) => {
  const mine = await benchOf(server);
  benches.push(mine);
  assert.ok((await mine.store.createPlatform()).ok);
  const service = await started(t, mine);
  assert.equal(reasonOf((await ask(service, api, create(firmA))).body), 'ok');
  mine.stop();
  const began = performance.now();
  await pause(2000);
  assert.equal(await readiness(service), 200, 'it answered a moment ago');
  assert.equal(reasonOf((await ask(service, api, fetchLeaf())).body), 'unavailable');
  await until('it is not ready', async () => (await readiness(service)) === 503, 25);
  const took = performance.now() - began;
  assert.ok(took > 4500 && took < 12_000, `it took ${String(took)} ms`);
  assert.equal((await fetch(`${service.health}/healthz`)).status, 200);
  mine.start();
  await until('it is ready again', async () => (await readiness(service)) === 200, 25);
  assert.equal(reasonOf((await ask(service, api, fetchLeaf())).body), 'ok');
  const codes = service.codes().filter((code) => code.startsWith('database.'));
  assert.deepEqual(codes, ['database.unreachable', 'database.reachable']);
});

test('key program: a root file that breaks a rule ends it with 2, and the door never opened [LD-187, ADR-021]', async (t) => {
  const seed = randomBytes(32);
  const good = rootFileOf(seed);
  const link = join(shop.folder, 'link');
  symlinkSync(good, link);
  const folder = join(shop.folder, 'folder');
  mkdirSync(folder);
  const open = rootFileOf(seed);
  chmodSync(open, 0o640);
  const cases = [
    [join(shop.folder, 'nowhere'), 'absent'],
    [link, 'not_a_file'],
    [folder, 'not_a_file'],
    [open, 'mode'],
    [shop.write('short', rootText(seed).slice(0, -2)), 'form'],
    [shop.write('unversioned', rootText(seed).slice(2)), 'form'],
    [shop.write('empty', ''), 'form'],
  ];
  if (process.geteuid?.() === 0) {
    const others = rootFileOf(seed);
    chownSync(others, 1234, 1234);
    cases.push([others, 'owner']);
  }
  for (const [path = '', rule = ''] of cases) {
    const service = await launched(t, bench, { RCM_KEYS_ROOT_FILE: path });
    assert.equal(await service.ended, 2, rule);
    const [line, ...more] = service.output().split('\n');
    const { code, reason } = JSON.parse(line ?? '') as { code: string; reason: string };
    assert.deepEqual([code, reason, more], ['keys.no_root', rule, ['']]);
    for (const form of formsOf(seed)) assert.ok(!service.output().includes(form.slice(0, 20)));
  }
});

test('key program: a root of another database ends it with 3, and the door never opened [LD-187, ADR-021]', async (t) => {
  const other = randomBytes(32);
  for (const text of [rootText(other), rootText(bench.rootBytes).replace('1', '2')]) {
    const path = shop.write(`other-${String((roots += 1))}`, text);
    const service = await launched(t, bench, { RCM_KEYS_ROOT_FILE: path });
    assert.equal(await service.ended, 3);
    assert.deepEqual(service.codes(), ['service.start', 'keys.no_root']);
    for (const form of formsOf(other)) assert.ok(!service.output().includes(form));
  }
});

test('key program: a wrong setting ends it with 1, and is named without its value [LD-187, NFR-SEC-09]', async (t) => {
  const holder = createServer().listen(0, '127.0.0.1');
  await once(holder, 'listening');
  t.after(() => holder.close());
  const taken = String((holder.address() as { port: number }).port);
  const strange = shop.authority().issue('/CN=localhost');
  for (const [more, code] of [
    [{ RCM_KEYS_PORT: 'Seeded' }, 'setting.rcm_keys_port'],
    [{ RCM_KEYS_ROOT_FIL: 'Seeded' }, 'setting.rcm_keys_root_fil'],
    [{ NODE_OPTIONS: '--heapsnapshot-signal=SIGUSR2' }, 'setting.node_options'],
    [
      { RCM_KEYS_SERVER_KEY: shop.write('strange.key', strange.key) },
      'setting.rcm_keys_server_key',
    ],
    [{ NODE_TLS_REJECT_UNAUTHORIZED: '0' }, 'setting.node_tls_reject_unauthorized'],
    [{ [`RCM_KEYS_${'A'.repeat(30)}`]: 'Seeded' }, 'setting.rcm_keys_name_too_long'],
    [
      {
        RCM_KEYS_DATABASE_URL: String(environmentOf(bench).RCM_KEYS_DATABASE_URL).replace(
          /sslkey=.*/,
          'sslkey=/nowhere/Seeded',
        ),
      },
      'setting.sslkey',
    ],
    [{ PORT: taken }, 'port.taken'],
    [{ RCM_KEYS_PORT: taken }, 'port.taken'],
  ] as const) {
    const service = await launched(t, bench, more);
    assert.equal(await service.ended, 1, code);
    const last = service.output().trimEnd().split('\n').at(-1) ?? '';
    const { error } = JSON.parse(last) as { error: { code: string } };
    assert.equal(error.code, code);
    assert.ok(!service.output().includes('Seeded') && !service.output().includes(shop.folder));
  }
  // The program itself takes its settings from the environment, and has a name of its own.
  const main = run(t, {}, [join(import.meta.dirname, 'main.ts')]);
  assert.equal(await main.ended, 1);
  assert.match(main.output(), /"code":"setting\.rcm_keys_database_url"/);
  for (const [name, said] of [
    ['main.ts', /"code":"setting\.node_arguments"/],
    ['init.ts', /^init: take the arguments of node away/],
  ] as const) {
    const flag = '--heapsnapshot-signal=SIGUSR2';
    const flagged = run(t, environmentOf(bench), [flag, join(import.meta.dirname, name)]);
    assert.equal(await flagged.ended, 1);
    assert.match(flagged.output(), said);
  }
});

test('key program: with its output closed nothing is given, and it lives on [NFR-KEY-05]', async (t) => {
  const service = await started(t);
  const firm = uuid('c1');
  assert.equal(reasonOf((await ask(service, api, create(firm))).body), 'ok');
  assert.equal(reasonOf((await ask(service, api, fetchLeaf(firm))).body), 'ok');
  service.stopReading();
  const unavailable = { ok: false, reason: 'unavailable' };
  const other = authority.issue('/CN=rcm_application');
  for (const [pair, asked] of [
    [api, fetchLeaf(firm)],
    [api, create(uuid('c2'))],
    [api, { operation: 'object.open' }],
    [other, fetchLeaf(firm)],
    [api, fetchLeaf(firm)],
  ] as [Pair, object][]) {
    // A name that is not in the table is answered before its body is read.
    const text = pair === other ? JSON.stringify(unavailable) : answerOf(unavailable);
    assert.equal((await ask(service, pair, asked)).text, text);
  }
  assert.equal((await fetch(`${service.health}/healthz`)).status, 200);
  assert.ok(!service.isOver());
});

const onLinux = {
  skip: process.platform === 'linux' ? false : 'the memory of a process is read on Linux',
};

test(
  'key program: after an answer its memory holds no text of a key, and once it has collected none of its bytes [NFR-KEY-09]',
  onLinux,
  async (t) => {
    for (const fetches of [1, 1, 1, 30]) {
      const service = await started(t, bench, {}, ['--expose-gc']);
      const firm = `0193a000-0000-7000-8000-${randomBytes(6).toString('hex')}`;
      assert.equal(reasonOf((await ask(service, api, create(firm))).body), 'ok');
      // The control: the certificate of the door stays, and the search finds it.
      const control = new Map([['control', Buffer.from(own.cert.split('\n')[2] ?? '')]]);
      const texts = new Map<string, Uint8Array>();
      const bytes = new Map<string, Uint8Array>();
      for (let turn = 0; turn < fetches; turn += 1) {
        const leaves = (await ask(service, api, fetchLeaf(firm))).body as Leaves;
        for (const kind of ['data', 'hash'] as const) {
          const text = leaves[kind].keys[0]?.key ?? assert.fail();
          assert.equal(text.length, 44);
          // Without its last signs, and the middle of it, which a head of a block would leave.
          texts.set(kind, Buffer.from(text.slice(0, 42)));
          texts.set(`${kind} in part`, Buffer.from(text.slice(16, 40)));
          const key = Buffer.from(text, 'base64');
          assert.equal(key.length, 32);
          // In quarters: memory that was given back can keep the end of what stood in it.
          for (const at of [0, 8, 16, 24]) {
            bytes.set(`${kind} from byte ${String(at)}`, key.subarray(at, at + 8));
          }
        }
      }
      await pause(100);
      const search = (wanted: Map<string, Uint8Array>): Record<string, number> => {
        const { control: isThere = 0, ...found } = Object.fromEntries(
          foundIn(service.pid, new Map([...control, ...wanted])),
        );
        assert.ok(isThere > 0, 'the search finds what is there');
        return found;
      };
      const noneOf = (wanted: Map<string, Uint8Array>): Record<string, number> =>
        Object.fromEntries([...wanted.keys()].map((name) => [name, 0]));
      const what = `after ${String(fetches)}`;
      assert.deepEqual(search(texts), noneOf(texts), what);
      // Until it collects there is one key object of each fetch, with the bytes inside it.
      const uncollected = search(bytes);
      for (const [name, count] of Object.entries(uncollected)) {
        assert.ok(count <= fetches, `${what}: ${name} ${String(count)} times`);
      }
      service.signal('SIGUSR2');
      await until('it has collected', () => service.codes().includes('test.collected'));
      const all = new Map([...texts, ...bytes]);
      assert.deepEqual(search(all), noneOf(all), what);
    }
  },
);

test(
  'key program: one connection cannot fill its memory with calls that are sent on and on [LD-187]',
  onLinux,
  async (t) => {
    const service = await started(t);
    /** The most memory that it ever had, in MB. */
    const most = (): number => {
      const text = readFileSync(`/proc/${String(service.pid)}/status`, 'utf8');
      return Number(/^VmHWM:\s+(\d+) kB$/m.exec(text)?.[1]) / 1024;
    };
    const release = await holding(bench, uuid('f1'));
    const line = await lineTo(service, api);
    line.socket.write(message(create(uuid('f1'))));
    await pause(300);
    const before = most();
    const block = 'GET / HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(2000);
    const deadline = performance.now() + 1500;
    while (!line.socket.destroyed && performance.now() < deadline) {
      if (!line.socket.write(block)) await pause(1);
    }
    await pause(200);
    await release();
    const more = most() - before;
    // The state of one block of calls at most: what was kept of them all was gigabytes.
    assert.ok(before > 20 && more < 40, `it took ${String(more)} MB more`);
    assert.ok(line.socket.destroyed, 'the connection is ended');
    assert.equal(reasonOf((await ask(service, api, create(uuid('f2')))).body), 'ok');
    // Every line is one of ours, and the runtime had nothing to warn of.
    for (const one of service.output().trimEnd().split('\n')) {
      assert.equal((JSON.parse(one) as { service: string }).service, 'keys', one);
    }
  },
);

test('key program: whatever ends it, what its door holds is overwritten first [NFR-KEY-09]', async (t) => {
  const service = await started(t, bench, { TEST_TELL_WIPE: '1' });
  const line = await lineTo(service, api);
  line.socket.write(head(100));
  await pause(200);
  service.signal();
  await pause(200);
  assert.ok(!service.codes().includes('test.wiped'));
  service.signal();
  assert.equal(await service.ended, 143);
  assert.equal(service.codes().at(-1), 'test.wiped');
});

test('key program: its connections to the database are as many as its login declares, or it does not start [LD-181]', () => {
  assert.equal(connectionsOf([{ name: 'rcm_key_service', connections: 7 }]), 7);
  for (const logins of [
    [],
    [{ name: 'another', connections: 7 }],
    [{ name: 'rcm_key_service', connections: 0 }],
  ]) {
    assert.throws(() => connectionsOf(logins), /declares no connections/);
  }
});

/** Keeps the making of a firm waiting, until it is let go. */
async function holding(of: Bench, firm: string): Promise<() => Promise<void>> {
  const release = Promise.withResolvers<undefined>();
  const isHeld = Promise.withResolvers<undefined>();
  const held = of.database
    .transaction(async (query) => {
      await query(
        `INSERT INTO keys.wrapping_key (kind, firm, version, wrapped, wrapped_by_version)
         SELECT 'firm', $1, 1, wrapped, 1 FROM keys.wrapping_key WHERE kind = 'platform'`,
        [firm],
      );
      isHeld.resolve(undefined);
      await release.promise;
      throw new Error('undone');
    })
    .catch((error: unknown) => {
      isHeld.reject(error);
    });
  await isHeld.promise;
  return async () => {
    release.resolve(undefined);
    await held;
  };
}

test('key program: told to stop, it answers the call that runs and ends well [LD-187]', async (t) => {
  const service = await started(t);
  const firm = uuid('d1');
  const release = await holding(bench, firm);
  const answer = ask(service, api, create(firm));
  await pause(500);
  const began = performance.now();
  service.signal();
  await pause(200);
  assert.ok(!service.isOver(), 'it waits for the call');
  assert.equal(await isListening(service), false);
  await release();
  assert.equal(reasonOf((await answer).body), 'ok');
  assert.equal(await service.ended, 0);
  assert.ok(performance.now() - began < 5000);
  assert.deepEqual(service.codes().slice(-2), ['keys.make', 'service.stop']);
});

test('key program: a call that does not end is cut after five seconds, and a second signal ends it at once [LD-187]', async (t) => {
  const [slow, twice] = [await started(t), await started(t)];
  const lines = await Promise.all([slow, twice].map((service) => lineTo(service, api)));
  // A body that never comes.
  for (const { socket } of lines) socket.write(head(100));
  await pause(300);
  const began = performance.now();
  slow.signal();
  twice.signal('SIGINT');
  await pause(300);
  assert.ok(!twice.isOver());
  twice.signal();
  assert.equal(await twice.ended, 143);
  assert.ok(performance.now() - began < 2500);
  assert.equal(await slow.ended, 0);
  const took = performance.now() - began;
  assert.ok(took > 4900 && took < 8000, `it took ${String(took)} ms`);
});

test('key program: a signal opens it to no debugger, its name is fixed, and a stop is heard all the time [LD-187, NFR-KEY-09, NFR-AVL]', async (t) => {
  const service = await started(t);
  service.signal('SIGUSR1');
  await pause(500);
  assert.equal((await fetch(`${service.health}/healthz`)).status, 200);
  assert.doesNotMatch(service.output(), /[Dd]ebugger/);
  await assert.rejects(fetch('http://127.0.0.1:9229/json/version'));

  const main = run(
    t,
    {
      ...environmentOf(bench),
      PORT: String(await freePort()),
      RCM_KEYS_PORT: String(await freePort()),
    },
    ['--import', tellingOfRemoved, join(import.meta.dirname, 'main.ts')],
  );
  // Its database is a pooler that is not there: it lives, and says so once.
  await until('it has started', () => main.codes().includes('database.unreachable'));
  if (process.platform === 'linux') {
    assert.match(readFileSync(`/proc/${String(main.pid)}/cmdline`, 'utf8'), /^rcm-keys\0*$/);
  }
  assert.ok(!main.isOver());
  assert.match(main.output(), /"code":"database\.unreachable","why":"away"/);
  // Each signal was heard all the time: what listens now was there before the other went.
  const removed = main.codes().filter((code) => code.startsWith('removed'));
  assert.deepEqual(removed, ['removed SIGTERM, left 1', 'removed SIGINT, left 1']);
  main.signal();
  assert.equal(await main.ended, 0);
  assert.equal(main.codes().filter((code) => code === 'service.stop').length, 1);
});

test('key program: two hundred calls in a second over kept connections are each answered [NFR-KEY-05]', async (t) => {
  const service = await started(t);
  const firm = uuid('e1');
  assert.equal(reasonOf((await ask(service, api, create(firm))).body), 'ok');
  const lines: Awaited<ReturnType<typeof lineTo>>[] = [];
  // Not all at once: only sixteen may be at their handshake.
  for (let few = 0; few < 5; few += 1) {
    lines.push(...(await Promise.all(Array.from({ length: 8 }, () => lineTo(service, api)))));
  }
  await Promise.all(
    lines.map(async ({ socket, said }) => {
      for (let turn = 1; turn <= 5; turn += 1) {
        socket.write(message(fetchLeaf(firm)));
        await until('the answer', () => (said().match(/\{"ok":[^\n]*\}/g) ?? []).length === turn);
      }
      assert.equal(said().match(/\{"ok":true,/g)?.length, 5);
      socket.destroy();
    }),
  );
  const fetches = service.codes().filter((code) => code === 'keys.fetch');
  assert.equal(fetches.length, 200);
});

test('key program: a caller that asks again as soon as it was answered keeps its connection [LD-187]', async (t) => {
  const service = await started(t);
  const lines = await Promise.all([1, 2, 3, 4].map(() => lineTo(service, api)));
  await Promise.all(
    lines.map(async ({ socket }) => {
      const asked = message(create(firmA));
      const answers = Promise.withResolvers<number>();
      let count = 0;
      socket.on('data', (chunk: Buffer) => {
        // The body comes by itself, after the head.
        if (chunk.at(-1) !== 0x7d) return;
        count += 1;
        if (count === 1500) answers.resolve(count);
        else socket.write(asked);
      });
      socket.once('close', () => {
        answers.resolve(count);
      });
      socket.write(asked);
      assert.equal(await answers.promise, 1500);
      socket.destroy();
    }),
  );
});
