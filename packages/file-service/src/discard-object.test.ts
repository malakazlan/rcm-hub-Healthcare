import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ObjectStoreError } from '@rcm/object-store';
import { discardObject, FileServiceError, type KeyRefusal, type ObjectToDiscard } from './index.ts';

const token = 'ab3f0000-0000-4000-8000-00000000000a';
const gone: ObjectToDiscard = {
  firm: '0193a000-0000-7000-8000-00000000000a',
  practice: null,
  objectToken: token,
  reference: '0193a000-0000-7000-8000-00000000000b',
  actor: { job: '0193a000-0000-7000-8000-00000000000c' },
};

/** A store and a key service that note what they are asked, and fail as they are told. */
function ports(failing: { store?: Error; keys?: KeyRefusal['reason'] } = {}) {
  const asked: unknown[] = [];
  return {
    asked,
    store: {
      delete: (location: string) => {
        asked.push(['delete', location]);
        return failing.store === undefined ? Promise.resolve() : Promise.reject(failing.store);
      },
    },
    keys: {
      release: (named: ObjectToDiscard) => {
        asked.push(['release', named]);
        return Promise.resolve(
          failing.keys === undefined
            ? ({ ok: true } as const)
            : ({ ok: false, reason: failing.keys } as const),
        );
      },
    },
  };
}
const both = [
  ['delete', `ab/${token}`],
  ['release', gone],
];
const reasonOf = async (work: Promise<void>): Promise<string> => {
  try {
    await work;
    return 'discarded';
  } catch (error) {
    assert.ok(error instanceof FileServiceError);
    assert.ok(!error.message.includes(token));
    return error.reason;
  }
};

test('discard: the bytes go and the key is released, and it is given no database [FR-P4-035]', async () => {
  // It takes the store, the keys and the names of the object: no SQL can run in it.
  assert.equal(discardObject.length, 2);
  const all = ports();
  assert.equal(await reasonOf(discardObject(all, gone)), 'discarded');
  assert.deepEqual(all.asked, both);
});

test('discard: a store that fails is told, and the key is released all the same [FR-P4-035]', async () => {
  const all = ports({ store: new ObjectStoreError('io') });
  assert.equal(await reasonOf(discardObject(all, gone)), 'store_unavailable');
  assert.deepEqual(all.asked, both);
  // Of the two that fail the store is told: its bytes are what is left.
  const none = ports({ store: new ObjectStoreError('io'), keys: 'unavailable' });
  assert.equal(await reasonOf(discardObject(none, gone)), 'store_unavailable');
  assert.deepEqual(none.asked, both);
});

test('discard: an object that is discarded already is discarded again without an error [FR-P4-035]', async () => {
  const all = ports();
  assert.equal(await reasonOf(discardObject(all, gone)), 'discarded');
  const after = ports({ store: new ObjectStoreError('not_found'), keys: 'destroyed' });
  assert.equal(await reasonOf(discardObject(after, gone)), 'discarded');
  assert.deepEqual(after.asked, both);
  // That the bytes are gone says nothing of the key.
  const held = ports({ store: new ObjectStoreError('not_found'), keys: 'unavailable' });
  assert.equal(await reasonOf(discardObject(held, gone)), 'keys_unavailable');
});

test('discard: a key that is gone is released, and one that cannot be is told [FR-P4-035]', async () => {
  for (const [refusal, said] of [
    ['not_found', 'discarded'],
    ['destroyed', 'discarded'],
    ['unavailable', 'keys_unavailable'],
    ['not_allowed', 'keys_unavailable'],
    ['bad_request', 'keys_unavailable'],
    ['exists', 'defect'],
  ] as const) {
    const all = ports({ keys: refusal });
    assert.equal(await reasonOf(discardObject(all, gone)), said, refusal);
    assert.deepEqual(all.asked, both);
  }
});
