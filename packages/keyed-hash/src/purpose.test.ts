import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Purpose } from './index.ts';
import { checkedPurposes, definePurposes } from './purpose.ts';
import { purposes } from './purposes.ts';
import { purpose, version } from './test-support/samples.ts';

const right = purpose('member_identifier', version({ value: 'text' }));
const [rightVersion] = right.versions;
const field = { name: 'value', form: 'text' };

const problemsOf = (...list: unknown[]): string[] => {
  const result = definePurposes(list as Purpose[]);
  return result.ok ? [] : result.problems;
};
const many = <Item>(length: number, make: (index: number) => Item): Item[] =>
  Array.from({ length }, (_, index) => make(index));
const inVersion = (change: object): unknown => ({
  ...right,
  versions: [{ ...rightVersion, ...change }],
});
const inField = (change: object): unknown => inVersion({ fields: [{ ...field, ...change }] });

const nameRule = 'give it 1 to 63 small letters, digits and underscores, a letter first';
const exactly = 'write exactly these, as plain values';
const noFields = 'member_identifier: it has no list of 1 to 16 fields in version 1; write one';
const noVersions = 'member_identifier: it has no list of 1 to 255 versions; write one';
const keyVersionRule =
  'member_identifier: version 1 has a wrong key version; give it a whole number from 1 to 255';

/** Each rule, what breaks it, and the one problem that each of these gives. */
const rules: Record<string, [problem: string, ...broken: unknown[]]> = {
  'a purpose is a plain object of its three fields': [
    `purpose 1: it is not an object of name, key, versions; ${exactly}`,
    null,
    undefined,
    'member_identifier',
    [right],
    { name: right.name, key: right.key },
    { ...right, note: 'a' },
    { name: right.name, key: right.key, version: right.versions },
    Object.create(right),
    Object.defineProperty({ ...right }, 'name', {
      enumerable: true,
      get: () => 'member_identifier',
    }),
  ],
  'a name has its pattern': [
    `purpose 1: it has a wrong name; ${nameRule}`,
    ...['', 'A', '1a', '_a', 'a-b', 'a b', 'a.b', 'a\n', 'é', 'a'.repeat(64), 5, ['a']].map(
      (name) => ({ ...right, name }),
    ),
  ],
  'a purpose names its key': [
    'member_identifier: it names no key; write firm or platform',
    ...['', 'Firm', 'practice', undefined, ['firm']].map((key) => ({ ...right, key })),
  ],
  'a purpose has 1 to 255 versions': [
    noVersions,
    ...[[], undefined, {}, new Set(right.versions), new Array(3)].map((versions) => ({
      ...right,
      versions,
    })),
    { ...right, versions: many(256, () => rightVersion) },
  ],
  'a purpose has a live version': [
    'member_identifier: it has no live version; add a version that is live',
    inVersion({ live: false }),
    { ...right, versions: many(2, () => ({ ...rightVersion, live: false })) },
  ],
  'the live versions have the same fields in the same order': [
    'member_identifier: its live versions have different fields; give each the same names in the same order',
    ...[
      version({ other: 'text' }),
      version({ value: 'text', other: 'text' }),
      version({ other: 'text', value: 'text' }),
    ].map((second) => ({ ...right, versions: [rightVersion, second] })),
    {
      ...right,
      versions: [version({ a: 'text', b: 'text' }), version({ b: 'text', a: 'text' })],
    },
  ],
  'a version is a plain object of its three fields': [
    `member_identifier: version 1 is not an object of keyVersion, fields, live; ${exactly}`,
    { ...right, versions: [null] },
    { ...right, versions: [{ keyVersion: 1, fields: [field] }] },
    inVersion({ retired: true }),
  ],
  'a key version is 1 to 255': [
    keyVersionRule,
    ...[0, -1, 256, 1.5, NaN, '1', 1n, undefined].map((keyVersion) => inVersion({ keyVersion })),
  ],
  'a version says if it is live': [
    'member_identifier: version 1 does not say if it is live; write true or false',
    ...[undefined, 0, 1, 'false', null].map((live) => inVersion({ live })),
  ],
  'a version has 1 to 16 fields': [
    noFields,
    ...[[], undefined, { 0: field }].map((fields) => inVersion({ fields })),
    inVersion({ fields: many(17, (index) => ({ ...field, name: `field_${String(index)}` })) }),
  ],
  'a field is a plain object of its two fields': [
    `member_identifier: field 1 of version 1 is not an object of name, form; ${exactly}`,
    inVersion({ fields: ['value'] }),
    inVersion({ fields: [{ name: 'value' }] }),
    inField({ optional: true }),
  ],
  'the name of a field has its pattern': [
    `member_identifier: field 1 of version 1 has a wrong name; ${nameRule}`,
    ...['', 'Value', '1a', 'a-b', 'a'.repeat(64), 5].map((name) => inField({ name })),
  ],
  'the names of the fields are different': [
    'member_identifier: version 1 has two fields of one name; give each a name of its own',
    inVersion({ fields: [field, field] }),
    inVersion({ fields: [field, { ...field, name: 'other' }, { ...field, form: 'uuid' }] }),
  ],
  'a form is one of the list': [
    'member_identifier: field 1 of version 1 has no form of the list; use one of text, uuid, bytes, whole_number',
    ...['', 'Text', 'folded_text', 'toString', '__proto__', undefined, ['text']].map((form) =>
      inField({ form }),
    ),
  ],
};

for (const [rule, [problem, ...broken]] of Object.entries(rules)) {
  test(`purposes: ${rule} [ADR-053]`, () => {
    assert.ok(broken.length > 0);
    broken.forEach((wrong, index) => {
      assert.deepEqual(problemsOf(wrong), [problem], `case ${String(index + 1)}`);
    });
  });
}

test('purposes: a name is that of one purpose [ADR-053]', () => {
  const other = purpose('member_identifier', version({ value: 'bytes' }));
  assert.deepEqual(problemsOf(right, other), [
    'member_identifier: it is declared more than once; give each purpose a name of its own',
  ]);
  assert.equal(problemsOf(right, other, other).length, 2);
  assert.deepEqual(problemsOf(right, { ...other, name: 'other' }), []);
});

test('purposes: every problem of every purpose is given, sorted [ADR-053]', () => {
  const problems = problemsOf(
    { ...right, name: 'second', key: 'other', versions: [] },
    right,
    {
      ...right,
      name: 'first',
      versions: [
        { keyVersion: 0, fields: [{ name: 'A', form: 'a' }, null, 'b'], live: 'yes' },
        { ...rightVersion, keyVersion: 256 },
      ],
    },
    null,
  );
  assert.deepEqual(problems, [
    `first: field 1 of version 1 has a wrong name; ${nameRule}`,
    'first: field 1 of version 1 has no form of the list; use one of text, uuid, bytes, whole_number',
    `first: field 2 of version 1 is not an object of name, form; ${exactly}`,
    `first: field 3 of version 1 is not an object of name, form; ${exactly}`,
    'first: version 1 does not say if it is live; write true or false',
    'first: version 1 has a wrong key version; give it a whole number from 1 to 255',
    'first: version 2 has a wrong key version; give it a whole number from 1 to 255',
    `purpose 4: it is not an object of name, key, versions; ${exactly}`,
    'second: it has no list of 1 to 255 versions; write one',
    'second: it names no key; write firm or platform',
  ]);
});

test('purposes: what is right is a list, at every limit and when it is empty [ADR-053]', () => {
  const empty = definePurposes([]);
  assert.ok(empty.ok);
  assert.equal(empty.find('member_identifier'), undefined);
  assert.equal(empty.find('constructor'), undefined);

  const largest: Purpose = {
    name: `a${'_9'.repeat(31)}`,
    key: 'platform',
    versions: many(255, (index) => ({
      keyVersion: index + 1,
      fields: many(16, (at) => ({ name: `f${String(at)}`, form: 'uuid' as const })),
      live: index === 0,
    })),
  };
  const list = definePurposes([right, largest]);
  assert.ok(list.ok);
  assert.deepEqual(list.find(largest.name), largest);
  assert.deepEqual(list.find('member_identifier'), right);
  assert.equal(list.find('member_identifier'), list.find('member_identifier'));
  assert.equal(list.find('other'), undefined);
  assert.ok(Object.isFrozen(list));

  // Between live versions the forms may differ, and one that is not live has its own fields.
  const changing = [
    version({ a: 'text', b: 'text' }),
    version({ other: 'text' }, { live: false }),
    version({ a: 'bytes', b: 'uuid' }),
  ];
  assert.deepEqual(problemsOf(purpose('changing', ...changing)), []);

  // The list of the product is a right one.
  assert.deepEqual(
    purposes.map(({ name }) => name),
    ['file_content', 'text_page', 'text_version'],
  );
  assert.ok(Object.isFrozen(purposes));
  assert.ok(definePurposes(purposes).ok);

  // A program that needs the list does not start with a wrong one.
  assert.deepEqual(checkedPurposes([right]).find('member_identifier'), right);
  const wrong = { ...right, versions: [] };
  assert.throws(() => checkedPurposes([{ ...wrong, name: 'other' }, wrong]), {
    message: `${noVersions}\n${noVersions.replace('member_identifier', 'other')}`,
  });
});

test('purposes: what is no list is refused, and nothing throws [ADR-053]', () => {
  const trap = (): never => {
    throw new Error('This cannot be read.');
  };
  const throwing = new Proxy([right], { ownKeys: trap, getOwnPropertyDescriptor: trap });
  const computed = Object.defineProperty([right], 0, { enumerable: true, get: () => right });
  const closed = Proxy.revocable([], {});
  closed.revoke();
  const noLists: unknown[] = [
    undefined,
    null,
    'a',
    { 0: right, length: 1 },
    new Array(1),
    Object.assign([right], { note: 'a' }),
    computed,
    throwing,
    closed.proxy,
  ];
  for (const wrong of noLists) {
    assert.deepEqual(definePurposes(wrong as Purpose[]), {
      ok: false,
      problems: ['purposes: this is no list; give a list of purposes'],
    });
  }
  // An item that is computed does not pass because every object has come to inherit a `value`.
  const everyObject = Object.prototype as unknown as Record<string, unknown>;
  try {
    everyObject.value = right;
    assert.equal(definePurposes(computed).ok, false);
  } finally {
    delete everyObject.value;
  }

  const trapped = new Proxy({ ...right }, { getOwnPropertyDescriptor: trap });
  assert.deepEqual(problemsOf(trapped), [
    `purpose 1: it is not an object of name, key, versions; ${exactly}`,
  ]);
});
