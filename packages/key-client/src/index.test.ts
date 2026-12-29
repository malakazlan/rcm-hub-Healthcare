import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { openKeyClient, type KeyClient, type KeyClientOptions } from './index.ts';

// The computer of a developer may have it, for its own network.
delete process.env.NODE_EXTRA_CA_CERTS;

const uuid = (tail: string): string => `0193a000-0000-7000-8000-${tail.padStart(12, '0')}`;
const [firm, practice, objectToken, reference, user] = ['a', 'a1', '71', '72', '1001'].map(
  uuid,
) as [string, string, string, string, string];
const unavailable = { ok: false, reason: 'unavailable' };
const nowhere = '/nowhere/at/all';

interface Opened {
  client: KeyClient;
  clock: { now: number };
  lines: unknown[][];
}
/** A client whose files are not there. */
function opened(t: TestContext, more: Partial<KeyClientOptions> = {}): Opened {
  const clock = { now: 0 };
  const lines: unknown[][] = [];
  const client = openKeyClient({
    ...{ address: 'localhost:1', serverName: 'localhost', clock: () => clock.now },
    ...{ certificate: nowhere, key: nowhere, authority: nowhere },
    told: (...line) => lines.push(line),
    ...more,
  });
  t.after(client.close);
  return { client, clock, lines };
}

test('key client: it does not open where the environment could undo its authority [ADR-021]', (t) => {
  for (const name of ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS']) {
    t.after(() => Reflect.deleteProperty(process.env, name));
    for (const value of ['0', '1', '']) {
      process.env[name] = value;
      assert.throws(() => opened(t), { name: 'Error', message: `take ${name} away` });
    }
    Reflect.deleteProperty(process.env, name);
  }
  opened(t);
});

test('key client: an address or a name that is none is refused at the opening [ADR-021]', (t) => {
  for (const address of [
    ...['', 'localhost', 'localhost:', 'localhost:0', 'localhost:65536', ':4200', 'a b:1'],
    ...['https://localhost:1', 'localhost:1/v1', 'localhost:1\r\nX: 1'],
  ]) {
    assert.throws(() => opened(t, { address }), TypeError, address);
  }
  for (const serverName of ['', 'a b', 'a\r\nX: 1']) {
    assert.throws(() => opened(t, { serverName }), TypeError, serverName);
  }
});

test('key client: without its files every call is unavailable, with one line a minute [ADR-021]', async (t) => {
  const { client, clock, lines } = opened(t);
  const why = { actor: { user }, reason: 'read' } as const;
  const named = { firm, practice, objectToken, ...why };
  const calls: (() => Promise<unknown>)[] = [
    () => client.leafKeys(firm),
    () => client.dataKeys(firm),
    () => client.hashKeys(firm, 1),
    () => client.newKey(named),
    () => client.openKey({ ...named, practice: null, reference }),
    () => client.createFirm(firm),
    () => client.createPractice(firm, practice),
  ];
  for (const call of calls) assert.deepEqual(await call(), unavailable);
  const line = ['key_client.silent', { op: 'leaf.fetch', firm, why: 'files' }];
  assert.deepEqual(lines, [line]);
  clock.now = 59_999;
  await client.leafKeys(firm);
  assert.equal(lines.length, 1);
  clock.now = 60_000;
  // More calls than there are places: none is lost when the files are not there.
  for (let count = 0; count < 20; count += 1) await client.leafKeys(firm);
  assert.deepEqual(lines, [line, line]);
});

test('key client: a request that is none of ours is the mistake of the caller [ADR-021]', async (t) => {
  const { client, lines } = opened(t);
  const actor = { user };
  const named = { firm, practice, objectToken, actor, reason: 'write' } as const;
  const wrong = firm.toUpperCase();
  const wrongs: [what: string, call: () => Promise<unknown>][] = [
    ['firm', () => client.leafKeys(wrong)],
    ['firm', () => client.dataKeys(`${firm}\n`)],
    ['firm', () => client.hashKeys('')],
    ['firm', () => client.createFirm(wrong)],
    ['practice', () => client.createPractice(firm, wrong)],
    ['firm', () => client.newKey({ ...named, firm: wrong })],
    ['practice', () => client.newKey({ ...named, practice: wrong })],
    ['practice', () => client.newKey({ ...named, practice: undefined as never })],
    ['objectToken', () => client.newKey({ ...named, objectToken: wrong })],
    ['user', () => client.newKey({ ...named, actor: { user: wrong } })],
    ['job', () => client.newKey({ ...named, actor: { job: wrong } })],
    ['reference', () => client.openKey({ ...named, reference: wrong })],
    ['request', () => client.newKey({ ...named, reason: 'x'.repeat(4096) as 'read' })],
  ];
  for (const [what, call] of wrongs) {
    await assert.rejects(call, (error) => {
      assert.ok(error instanceof TypeError);
      assert.match(error.message, new RegExp(`^${what}: `));
      // It names the place and never the value.
      assert.ok(!error.message.includes(wrong) && !error.message.includes('xxx'));
      return true;
    });
  }
  assert.deepEqual(lines, []);
});

test('key client: a program that closed it ends by itself, and one that asks then is told no [ADR-021]', () => {
  const text = `
    import { openKeyClient } from ${JSON.stringify(new URL('index.ts', import.meta.url).href)};
    const client = openKeyClient({
      address: 'localhost:1', serverName: 'localhost', clock: () => 0, told: () => undefined,
      certificate: '/x', key: '/x', authority: '/x',
    });
    const asked = client.createFirm('${firm}');
    client.close();
    client.close();
    const answers = [await asked, await client.leafKeys('${firm}'), await client.createFirm('${firm}')];
    process.stdout.write(JSON.stringify(answers));`;
  const { stdout, stderr, status } = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', text],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.deepEqual([stderr, status], ['', 0]);
  assert.deepEqual(JSON.parse(stdout), [unavailable, unavailable, unavailable]);
});
