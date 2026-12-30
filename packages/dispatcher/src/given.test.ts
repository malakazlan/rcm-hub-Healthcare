import assert from 'node:assert/strict';
import { test } from 'node:test';
import { subjectOf, targetFrom } from './given.ts';

const account = { type: 'account', id: '0193a000-0000-7000-8000-0000000000d1' };
const session = { type: 'session', id: '0193a000-0000-7000-8000-0000000000f1' };
const practice = '0193a000-0000-7000-8000-0000000000a1';

test('target: the firm may name records beside it, each field read once [FR-P3-003, LD-220]', () => {
  const records = [account, session];
  assert.deepEqual(targetFrom({ firm: true, records }), { firm: true, records });
  assert.deepEqual(targetFrom({ firm: true, records: [] }), { firm: true, records: [] });
  // Without them it is what it was, and says of none.
  assert.deepEqual(Object.entries(targetFrom({ firm: true })), [['firm', true]]);
  assert.deepEqual(targetFrom({ practices: [practice], records }), {
    practices: [practice],
    records,
  });

  let asks = 0;
  const shifting = {
    firm: true,
    get records() {
      asks += 1;
      return asks === 1 ? [account] : [session];
    },
  };
  assert.deepEqual(targetFrom(shifting), { firm: true, records: [account] });
  assert.equal(asks, 1);
  // What a record carries beside its type and its key is not taken.
  assert.deepEqual(targetFrom({ firm: true, records: [{ ...account, practice }] }), {
    firm: true,
    records: [account],
  });
});

test('target: refuses practices beside the firm, and a record that is none [ADR-006, LD-220]', () => {
  const wrong: Record<string, unknown> = {
    'practices beside the firm': { firm: true, practices: [practice] },
    'no practices beside the firm': { firm: true, practices: [] },
    'practices and records beside the firm': { firm: true, practices: [], records: [account] },
    'a firm that is a number': { firm: 1, records: [account] },
    'a firm that is false': { firm: false, records: [account] },
    'records that are no list': { firm: true, records: account },
    'records that are null': { firm: true, records: null },
    'a record that is none': { firm: true, records: [null] },
    'a record without its id': { firm: true, records: [{ type: 'account' }] },
    'a record without its type': { firm: true, records: [{ id: account.id }] },
    'a record whose id is a number': { firm: true, records: [{ type: 'account', id: 7 }] },
    'a second record without its id': { firm: true, records: [account, { type: 'session' }] },
    'a promise': Promise.resolve({ firm: true, records: [account] }),
    'records and no practices': { records: [account] },
  };
  for (const [what, value] of Object.entries(wrong)) {
    assert.throws(() => targetFrom(value), Error, what);
  }
});

test('target: an event is about the first record of the firm, without a practice [FR-P3-003, FR-P3-040, LD-220]', () => {
  assert.deepEqual(subjectOf({ firm: true, records: [account] }), { record: account });
  assert.deepEqual(subjectOf({ firm: true, records: [session, account] }), { record: session });
  // The keys are looked at: a practice that is there and is `undefined` is not left out.
  assert.deepEqual(Object.keys(subjectOf({ firm: true, records: [account] })), ['record']);
  assert.deepEqual(Object.keys(subjectOf({ firm: true, records: [] })), []);
  assert.deepEqual(Object.keys(subjectOf({ firm: true })), []);

  assert.deepEqual(subjectOf({ practices: [practice], records: [session, account] }), {
    practice,
    record: session,
  });
  assert.deepEqual(Object.entries(subjectOf({ practices: [practice] })), [['practice', practice]]);
  assert.deepEqual(Object.keys(subjectOf({ practices: [] })), []);
});
