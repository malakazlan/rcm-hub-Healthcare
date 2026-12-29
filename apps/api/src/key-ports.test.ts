import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import type { KeyClient } from '@rcm/key-client';
import { keysNotConnected } from '@rcm/file-service';
import { waitFor } from '@rcm/test-db';
import { filePortsOver, keyPorts } from './key-ports.ts';
import { certificatesIn } from './test-support/key-door.ts';

// The computer of a developer may have it, for its own network. The client refuses it.
delete process.env.NODE_EXTRA_CA_CERTS;

const top = mkdtempSync(join(tmpdir(), 'rcm-key-ports-'));
after(() => {
  rmSync(top, { recursive: true, force: true });
});
const firm = '0193b000-0000-7000-8000-00000000000a';

test('key ports: without the settings of the key service the ports are those of no key client [LD-208, LD-F-14]', () => {
  const told = (): never => assert.fail('a line was written');
  const { keys, hashKeys, close } = keyPorts(null, told);
  assert.equal(keys, keysNotConnected);
  assert.equal(hashKeys, keysNotConnected);
  close();
});

test('key ports: a firm that the key service refuses has no keys, and silence is unavailable [LD-208, ADR-021]', async () => {
  const asked: string[] = [];
  const over = (answer: Awaited<ReturnType<KeyClient['hashKeys']>>) =>
    filePortsOver({
      hashKeys: (of) => {
        asked.push(of);
        return Promise.resolve(answer);
      },
      newKey: () => assert.fail('newKey'),
      openKey: () => assert.fail('openKey'),
    }).hashKeys.hashKeys(firm);
  for (const [reason, wanted] of [
    ['unavailable', 'unavailable'],
    ['not_found', 'not_found'],
    ['not_allowed', 'not_found'],
    ['destroyed', 'not_found'],
  ] as const) {
    assert.deepEqual(await over({ ok: false, reason }), { ok: false, reason: wanted });
  }
  const answer = { ok: true, newest: 3, keyOf: () => undefined } as const;
  assert.equal(await over(answer), answer);
  assert.deepEqual([...new Set(asked)], [firm]);
});

/** A door that takes connections and says nothing. */
async function mute(t: TestContext): Promise<{ port: number; open: Set<Socket> }> {
  const open = new Set<Socket>();
  const door = createServer((socket) => {
    open.add(socket);
    socket.on('error', () => undefined).once('close', () => open.delete(socket));
    socket.resume();
  }).listen(0, '127.0.0.1');
  await once(door, 'listening');
  t.after(() => {
    door.close();
    for (const socket of open) socket.destroy();
  });
  return { port: (door.address() as AddressInfo).port, open };
}

test('key ports: closed, they leave no connection to the door and give no key [LD-208]', async (t) => {
  const { ofApi } = certificatesIn(join(top, 'files'));
  const { port, open } = await mute(t);
  const address = `127.0.0.1:${String(port)}`;
  const lines: unknown[] = [];
  const ports = keyPorts({ address, serverName: 'localhost', ...ofApi }, (code) => {
    lines.push(code);
  });
  t.after(ports.close);
  const unavailable = { ok: false, reason: 'unavailable' };
  const running = ports.hashKeys.hashKeys(firm);
  await waitFor('the call', () => open.size === 1);
  const began = performance.now();
  ports.close();
  assert.deepEqual(await running, unavailable);
  assert.ok(performance.now() - began < 500, 'it was not waited for');
  await waitFor('the end of the connection', () => open.size === 0);
  assert.deepEqual(await ports.hashKeys.hashKeys(firm), unavailable);
  assert.equal(open.size, 0);
  assert.deepEqual(lines, []);
});
