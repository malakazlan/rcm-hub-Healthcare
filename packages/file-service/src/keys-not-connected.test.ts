import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { keysNotConnected } from './index.ts';

test('keys: without a key client every call answers that no key can be had [LD-F-14]', async () => {
  const unavailable = { ok: false, reason: 'unavailable' };
  const named = {
    firm: randomUUID(),
    practice: null,
    objectToken: randomUUID(),
    actor: { user: randomUUID() },
  };
  assert.deepEqual(await keysNotConnected.newKey({ ...named, reason: 'write' }), unavailable);
  assert.deepEqual(
    await keysNotConnected.openKey({ ...named, reason: 'read', reference: randomUUID() }),
    unavailable,
  );
  assert.deepEqual(await keysNotConnected.hashKeys(named.firm), unavailable);
});
