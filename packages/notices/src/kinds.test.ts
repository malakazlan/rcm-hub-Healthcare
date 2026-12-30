import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { notices, readersOf, type NoticeKind } from './index.ts';
import { cases, chains, channels, classes, moments, recipients } from './lists.ts';

const kinds = notices.kinds;

const counted = (words: readonly (string | number)[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const word of words) counts[word] = (counts[word] ?? 0) + 1;
  return counts;
};

/** One line for each kind, every attribute in its place. */
const canonical = (kind: NoticeKind): string =>
  JSON.stringify([
    kind.code,
    kind.name,
    kind.milestone,
    kind.rules.map(({ to, chain }) => [to.map(({ who, only }) => [who, only ?? null]), chain]),
    kind.channels,
    kind.sent,
    kind.class,
    kind.mayTurnOff,
  ]);

test('notices: the list holds the 110 kinds without a gap, and its counts are those of the table [FR-P5-044]', () => {
  assert.deepEqual(
    kinds.map(({ code }) => code),
    Array.from({ length: 110 }, (_, at) => `NT-${String(at + 1).padStart(2, '0')}`),
  );
  assert.deepEqual(counted(kinds.map(({ milestone }) => milestone)), {
    1: 56,
    2: 26,
    3: 8,
    4: 2,
    5: 8,
    6: 10,
  });
  assert.deepEqual(counted(kinds.map((kind) => kind.channels.join('+'))), {
    'in_app+email': 94,
    email: 12,
    in_app: 4,
  });
  assert.deepEqual(
    counted(kinds.map((kind) => `${kind.class}${kind.mayTurnOff ? ', may be turned off' : ''}`)),
    { security: 39, urgent: 16, ordinary: 22, 'ordinary, may be turned off': 33 },
  );
  assert.deepEqual(
    counted(kinds.flatMap(({ rules }) => rules.map(({ chain }) => chain ?? 'none'))),
    {
      none: 66,
      'CH-1': 1,
      'CH-2': 3,
      'CH-3': 1,
      'CH-4': 14,
      'CH-5': 8,
      'CH-6': 8,
      'CH-7': 8,
      'CH-8': 1,
      'CH-9': 1,
      'CH-10': 3,
    },
  );
});

test('notices: the list is the one that was compared with the table [FR-P5-044]', () => {
  const digest = createHash('sha256').update(kinds.map(canonical).join('\n')).digest('hex');
  assert.equal(
    digest,
    'db50a3fbbdd736fd41efbf54ab4fea1aa8e3f511eed1afdfd72cf095ab363c7b',
    'the list changed: compare it with the table of kinds again, then correct this pin',
  );
});

test('notices: every kind has every attribute, and every word is of its list [FR-P5-001]', () => {
  assert.equal(kinds.length, 110);
  for (const kind of kinds) {
    assert.ok(kind.name.length > 0 && kind.name.length <= 120, kind.code);
    assert.ok(kind.rules.length > 0 && kind.sent.length > 0 && kind.channels.length > 0, kind.code);
    assert.ok(
      kind.rules.every(({ to }) => to.length > 0),
      kind.code,
    );
  }
  // Both ways: no kind has a word that is not listed, and no list has a word that is not used.
  const used = (words: readonly (string | null | undefined)[]): string[] =>
    [...new Set(words)].filter((word) => typeof word === 'string').sort();
  const rules = kinds.flatMap((kind) => kind.rules);
  const told = rules.flatMap(({ to }) => to);
  assert.deepEqual(used(told.map(({ who }) => who)), Object.keys(recipients).sort());
  assert.deepEqual(used(told.map(({ only }) => only)), [...cases].sort());
  assert.deepEqual(used(rules.map(({ chain }) => chain)), [...chains].sort());
  assert.deepEqual(used(kinds.flatMap(({ sent }) => sent)), [...moments].sort());
  assert.deepEqual(used(kinds.flatMap((kind) => kind.channels)), [...channels].sort());
  assert.deepEqual(used(kinds.map((kind) => kind.class)), [...classes].sort());
});

test('notices: a kind that goes to someone who is not a user is marked so, and goes by email [FR-P5-024] [SR-P5-16]', () => {
  const marked = kinds.filter((kind) => readersOf(kind).has('outsider'));
  // Written by hand from the table.
  const expected =
    '01 06 07 08 38 39 41 42 43 48 49 50 86 87 88 91 95 100 102 104 106 107 109'.split(' ');
  assert.deepEqual(
    marked.map(({ code }) => code),
    expected.map((number) => `NT-${number}`),
  );
  assert.ok(marked.every((kind) => kind.channels.includes('email')));
  const outsidersAlone = kinds.filter((kind) => !readersOf(kind).has('user'));
  assert.deepEqual(
    outsidersAlone.map(({ code }) => code),
    ['NT-01', 'NT-41', 'NT-43', 'NT-48', 'NT-88', 'NT-104'],
  );
});

test('notices: a security notice always goes by email and cannot be turned off [FR-P5-007] [FR-P5-045]', () => {
  const security = kinds.filter((kind) => kind.class === 'security');
  assert.equal(security.length, 39);
  assert.ok(security.every((kind) => kind.channels.includes('email')));
  assert.ok(kinds.every((kind) => !kind.mayTurnOff || kind.class === 'ordinary'));
});

test('notices: three kinds have wording and are ready, and no other is [FR-P5-001] [LD-224]', () => {
  assert.equal(kinds.length, 110);
  assert.deepEqual(
    kinds.filter(({ code }) => notices.wordingOf(code) !== 'not_ready').map(({ code }) => code),
    ['NT-02', 'NT-04', 'NT-09'],
  );
});
