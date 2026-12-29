import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { catalogue } from '@rcm/catalogue';
import { actions } from './actions.ts';
import { noFilePorts } from './no-file-ports.ts';
import { operations } from './operations.ts';

test('route: every operation of the product is declared right [ADR-040]', () => {
  // The server says how many problems there are, and this which.
  const registry = catalogue(operations, actions);
  assert.deepEqual(registry.ok ? [] : registry.problems, []);
});

test('release rows: what the listed operations of the files work with fails closed [LD-F-14]', async () => {
  const { store, keys, hashKeys, quarantine, acceptedHashes, whereFrom, logger } = noFilePorts;
  const refused = { code: 'files.no_ports' };
  for (const call of [
    () => store.put('a', Readable.from([])),
    () => store.get('a'),
    () => store.head('a'),
    () => store.delete('a'),
    () => store.list(),
    () => quarantine.directory,
    () => quarantine.space(),
    () => {
      logger.info('files.on');
    },
    () => {
      logger.warn('files.on');
    },
    () => {
      logger.error('files.on', null);
    },
  ]) {
    assert.throws(call, refused);
  }
  const unavailable = { ok: false, reason: 'unavailable' };
  const named = { firm: 'a', practice: null, objectToken: 'b', actor: { user: 'c' } };
  assert.deepEqual(await keys.newKey({ ...named, reason: 'write' }), unavailable);
  assert.deepEqual(await keys.openKey({ ...named, reason: 'read', reference: 'd' }), unavailable);
  assert.deepEqual(await hashKeys.hashKeys('a'), unavailable);
  assert.equal(acceptedHashes?.size, 0);
  assert.equal(whereFrom(), 'unknown');
});
