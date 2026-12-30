import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, createSecretKey, generateKeyPairSync, KeyObject } from 'node:crypto';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { fieldsOf } from './plain.ts';
import { hashesFor, infoOf, lengthBytes, messageOf } from './hash.ts';
import {
  versionOf,
  type Form,
  type HashKeys,
  type Purpose,
  type PurposeVersion,
  type Values,
} from './index.ts';
import { checkedPurposes, definePurposes } from './purpose.ts';
import { purposes } from './purposes.ts';
import {
  checked,
  hashesOf,
  hashOf,
  isHashOf,
  purpose,
  sample,
  shortOf,
  shortsOf,
  version,
} from './test-support/samples.ts';
import {
  differences,
  firstKey,
  hex,
  keys,
  productInFile,
  samplesInFile,
  secondKey,
  vectors,
} from './test-support/vectors.ts';

const uuid = '0193a000-0000-7000-8000-0000000000af';
const text = sample(version({ value: 'text' }));

/** The hash of one value in one form, past the types where a test needs it. */
const inForm = (form: Form, value: unknown): string =>
  hex(hashOf(sample(version({ value: form })), keys, { value } as Values));

/** Three versions with the same field; the middle one is not live. */
const threeVersions = [
  version({ value: 'text' }),
  version({ value: 'text' }, { keyVersion: 2, live: false }),
  version({ value: 'text' }, { keyVersion: 3 }),
];
const three = sample(...threeVersions);
const thirdKey = firstKey.toReversed();
const threeKeys: HashKeys = (keyVersion) => [firstKey, secondKey, thirdKey][keyVersion - 1];
const without =
  (missing: number): HashKeys =>
  (keyVersion) =>
    keyVersion === missing ? undefined : threeKeys(keyVersion);

/** Bytes with a field of their own that says how many they are. */
const saying = (bytes: Uint8Array, length: number): Uint8Array =>
  Object.defineProperty(bytes, 'length', { value: length });

/** A key object with a field of its own that says it has 32 bytes. */
const ofSize = (key: KeyObject): KeyObject =>
  Object.defineProperty(key, 'symmetricKeySize', { value: 32 });

/** The keys of the vectors, as key objects. */
const keyObjects: HashKeys = (keyVersion) => {
  const key = keys(keyVersion);
  assert.ok(key instanceof Uint8Array);
  return createSecretKey(key);
};

/** The message of the error that is thrown; it is a `TypeError` of ours. */
function messageFrom(act: () => unknown): string {
  try {
    act();
  } catch (error) {
    assert.ok(error instanceof TypeError);
    assert.equal(error.cause, undefined);
    return error.message;
  }
  return assert.fail('nothing was thrown');
}

test('keyed hash: the construction gives its vectors [ADR-053]', () => {
  // Computed by hand from the format: two fields under version 2, whose key is the second.
  const [several] = checked(
    purpose(
      'by_hand',
      version({ only: 'text' }, { live: false }),
      version({ reference: 'text', amount: 'whole_number' }, { keyVersion: 2 }),
    ),
  ) as [Purpose];
  const info = Buffer.concat([
    Buffer.from('72636d2e6b657965642d686173682e31', 'hex'), // rcm.keyed-hash.1
    Buffer.from('00', 'hex'),
    Buffer.from('62795f68616e64', 'hex'), // by_hand
    Buffer.from('00' + '02', 'hex'),
  ]);
  const message = Buffer.from(
    '02' + '00000003' + '41c3a9' + '00000008' + '0000000000000102', // "Aé" and 258
    'hex',
  );
  // The two steps of HKDF, each an HMAC: 32 bytes of nought for the salt, and one block.
  const extracted = createHmac('sha256', new Uint8Array(32)).update(secondKey).digest();
  const subKey = createHmac('sha256', extracted).update(info).update(Uint8Array.of(1)).digest();
  const full = createHmac('sha256', subKey).update(message).digest('hex');
  const values = { reference: 'Aé', amount: 258 };
  assert.equal(hex(hashOf(several, keys, values)), `02${full}`);
  assert.equal(hex(shortOf(several, keys, values)), `02${full.slice(0, 14)}`);

  // The vectors, which another implementation in another language reaches as well.
  const list = checked(...samplesInFile, ...productInFile);
  for (const vector of vectors) {
    const { name, version: place, values: given } = vector;
    const found = list.find((one) => one.name === vector.purpose);
    const made: PurposeVersion | undefined = found?.versions[place - 1];
    assert.ok(found && made, name);
    assert.equal(hex(infoOf(found.name, place)), vector.info, name);
    const held = fieldsOf(given);
    assert.ok(held);
    assert.equal(hex(messageOf(found.name, made, held)), vector.message, name);
    // A version that is not live makes no new hash: its old one is made again and compared.
    assert.equal(isHashOf(Buffer.from(vector.stored, 'hex'), found, keys, given), true, name);
    assert.equal(isHashOf(Buffer.from(vector.stored, 'hex'), found, keyObjects, given), true, name);
    if (!made.live) continue;
    const at: number = found.versions.slice(0, place - 1).filter(({ live }) => live).length;
    assert.equal(hex(hashesOf(found, keys, given)[at] ?? new Uint8Array()), vector.stored, name);
    assert.equal(hex(shortsOf(found, keys, given)[at] ?? new Uint8Array()), vector.short, name);
  }
  const forms = samplesInFile.flatMap(({ versions }) =>
    versions.flatMap(({ fields }) => fields.map(({ form }) => form)),
  );
  assert.deepEqual([...new Set(forms)].sort(), ['bytes', 'text', 'uuid', 'whole_number']);
  assert.equal(vectors.length, 20);
});

test('keyed hash: a version, once it has a vector, gives that vector for ever [ADR-053]', () => {
  // The purposes of the product, both ways: none without its vectors, none edited, none gone.
  assert.deepEqual(differences(purposes, productInFile), []);

  // That this finds what it looks for is shown with the samples, all of which stand there.
  assert.ok(samplesInFile.length > 0);
  assert.deepEqual(differences(samplesInFile, samplesInFile), []);
  const one = samplesInFile.find(({ name }) => name === 'sample_after_leak');
  assert.ok(one);
  const [first, second] = one.versions as [PurposeVersion, PurposeVersion];
  const inPlace = (changed: Partial<Purpose>): string[] =>
    differences([{ ...one, ...changed }], [one]);
  const withFirst = (changed: Partial<PurposeVersion>): string[] =>
    inPlace({ versions: [{ ...first, ...changed }, second] });
  const notAsInFile = (place: number): string =>
    `sample_after_leak version ${String(place)} is not in the file as it is in the list`;
  assert.deepEqual(withFirst({ live: false }), []);
  assert.deepEqual(withFirst({ keyVersion: 2 }), [notAsInFile(1)]);
  assert.deepEqual(withFirst(version({ reference: 'bytes' })), [notAsInFile(1)]);
  assert.deepEqual(withFirst(version({ other: 'text' })), [notAsInFile(1)]);
  assert.deepEqual(inPlace({ key: 'platform' }), [notAsInFile(1), notAsInFile(2)]);
  const third = [first, second, second];
  assert.deepEqual(inPlace({ versions: third }), [notAsInFile(3)]);
  // In both, and still without a vector.
  assert.deepEqual(differences([{ ...one, versions: third }], [{ ...one, versions: third }]), [
    notAsInFile(3),
  ]);
  assert.deepEqual(differences([one], []), [notAsInFile(1), notAsInFile(2)]);

  // What is gone: the last version, a version from the middle, a whole purpose.
  const secondIsGone = 'sample_after_leak version 2 is gone from the list';
  assert.deepEqual(inPlace({ versions: [first] }), [secondIsGone]);
  assert.deepEqual(inPlace({ versions: [second] }), [notAsInFile(1), secondIsGone]);
  const others = samplesInFile.filter((other) => other !== one);
  assert.deepEqual(differences(others, samplesInFile), [
    'sample_after_leak version 1 is gone from the list',
    secondIsGone,
  ]);
});

test('keyed hash: two purposes never share a hash, nor two splits of the same bytes [ADR-053]', () => {
  const pair = version({ first: 'text', second: 'text' });
  const [a, b, two] = checked(
    purpose('a', version({ value: 'text' })),
    purpose('b', version({ value: 'text' })),
    purpose('two', pair),
  ) as [Purpose, Purpose, Purpose];
  const differ = (...hashes: Uint8Array[]): void => {
    // Without the version byte, which alone would make some of them different.
    const bodies = hashes.map((hash) => hex(hash.subarray(1)));
    assert.equal(new Set(bodies).size, hashes.length);
  };
  const values = { value: 'INVENTED-0001' };
  differ(hashOf(a, keys, values), hashOf(b, keys, values));
  // Two versions with the same fields and the same key.
  const twins = hashesOf(
    sample(version({ value: 'text' }), version({ value: 'text' })),
    keys,
    values,
  );
  assert.equal(twins.length, 2);
  differ(...twins);
  // Two keys.
  differ(
    hashOf(a, keys, values),
    hashOf(a, () => secondKey, values),
  );

  // The same bytes split in another place, given to another field, or in one field.
  const split = (first: string, second: string): Uint8Array => hashOf(two, keys, { first, second });
  differ(split('ab', 'c'), split('a', 'bc'), split('abc', ''), split('', 'abc'), split('c', 'ab'));
  const messages = [
    messageOf('two', pair, new Map(Object.entries({ first: 'ab', second: 'c' }))),
    messageOf('two', pair, new Map(Object.entries({ first: 'a', second: 'bc' }))),
    messageOf('one', version({ value: 'text' }), new Map([['value', 'abc']])),
    // One field whose bytes are those of two fields with their lengths.
    messageOf('one', version({ value: 'text' }), new Map([['value', 'ab\0\0\0\u0001c']])),
  ];
  assert.deepEqual(messages.map(hex), [
    '02000000026162' + '0000000163',
    '020000000161' + '000000026263',
    '0100000003616263',
    '01000000076162' + '0000000163',
  ]);
  // A field that is not given is not an empty one.
  assert.throws(() => hashOf(two, keys, { first: 'abc' }), /^TypeError: two second: missing$/);
  // The place of a value is where the purpose has it, not where the caller wrote it.
  assert.deepEqual(hashOf(two, keys, { second: 'c', first: 'ab' }), split('ab', 'c'));
});

test('keyed hash: a value of another form than that of its field is refused [ADR-053]', () => {
  const refused = (form: Form, problem: string, ...values: unknown[]): void => {
    for (const value of values) {
      assert.equal(
        messageFrom(() => inForm(form, value)),
        `sample value: ${problem}`,
        `${form}: ${typeof value}`,
      );
    }
  };
  const nothing = [undefined, null, {}, [], true, Symbol('a')];
  const lying = Object.create(Uint8Array.prototype) as unknown;

  // Exactly as given: no trimming, no folding of case, no normalising.
  const texts = ['a', 'A', ' a', 'a ', '', 'caf\u00e9', 'cafe\u0301', '\ufeffa'];
  assert.equal(new Set(texts.map((value) => inForm('text', value))).size, texts.length);
  assert.equal('caf\u00e9', 'cafe\u0301'.normalize('NFC'));
  const halves = ['\ud83e', 'a\udd2a', '\udd2a\ud83e'];
  refused('text', 'not a text', ...nothing, ...halves, 5, 5n, Buffer.from('a'), new String('a'));

  assert.equal(inForm('uuid', uuid.toUpperCase()), inForm('uuid', uuid));
  assert.notEqual(inForm('uuid', uuid.replace('af', 'ae')), inForm('uuid', uuid));
  refused('uuid', 'not a uuid', ...nothing, '', uuid.replaceAll('-', ''), `{${uuid}}`);
  refused('uuid', 'not a uuid', ` ${uuid}`, `${uuid}\n`, `${uuid}0`, uuid.replace('af', 'ag'));
  refused('uuid', 'not a uuid', [uuid], Buffer.from(uuid.replaceAll('-', ''), 'hex'));

  assert.equal(inForm('bytes', Buffer.from([1, 2])), inForm('bytes', Uint8Array.of(1, 2)));
  assert.notEqual(inForm('bytes', new Uint8Array()), inForm('bytes', Uint8Array.of(0)));
  refused('bytes', 'not bytes', ...nothing, 'ab', [1, 2], Uint16Array.of(1), lying);
  refused('bytes', 'not bytes', new ArrayBuffer(2), new DataView(new ArrayBuffer(2)));
  // Fewer or more than they are, said by themselves or by their class.
  class Lying extends Uint8Array {
    override get length(): number {
      return 1;
    }
  }
  refused('bytes', 'not bytes', saying(Uint8Array.of(1, 2, 3), 1), saying(Uint8Array.of(1), 1));
  refused('bytes', 'not bytes', new Lying(3));
  // A length that does not fit in 4 bytes would be written as that of another value.
  assert.equal(hex(lengthBytes(0xffffffff, 'a')), 'ffffffff');
  assert.equal(
    messageFrom(() => lengthBytes(2 ** 32, 'sample value')),
    'sample value: too long',
  );

  const five = inForm('whole_number', 5);
  assert.equal(inForm('whole_number', 5n), five);
  assert.notEqual(inForm('whole_number', -5), five);
  assert.equal(inForm('whole_number', -0), inForm('whole_number', 0));
  const largest = 2n ** 63n - 1n;
  assert.notEqual(inForm('whole_number', largest), inForm('whole_number', -largest - 1n));
  assert.equal(inForm('whole_number', 2n ** 53n - 1n), inForm('whole_number', 2 ** 53 - 1));
  assert.ok(inForm('whole_number', 2n ** 53n));
  const large = [2 ** 53, -(2 ** 53), largest + 1n, -largest - 2n, 2n ** 64n + 5n];
  refused('whole_number', 'not a whole number of 64 bits', ...nothing, ...large);
  refused('whole_number', 'not a whole number of 64 bits', 0.5, NaN, Infinity, '5', '');
});

test('keyed hash: a long value and an empty one have a hash [ADR-053]', () => {
  const long = 'a'.repeat(1_000_000);
  assert.equal(hashOf(text, keys, { value: long }).length, 33);
  assert.notEqual(inForm('text', long), inForm('text', `${long.slice(1)}b`));
  assert.equal(hashOf(text, keys, { value: '' }).length, 33);
  assert.equal(inForm('bytes', new Uint8Array()).length, 66);
});

test('keyed hash: a purpose is on the list, or it is refused [ADR-053]', () => {
  const given = purpose('listed', version({ value: 'text' }));
  const ofList = hashesFor(checkedPurposes([given]));
  const { purpose: find, hashOf, isHashOf } = ofList;
  const listed = find('listed');
  assert.equal(listed, find('listed'));
  for (const name of ['', 'other', 'constructor', 'LISTED']) {
    assert.equal(
      messageFrom(() => find(name)),
      'purpose: no such name in the list',
    );
  }
  const values = { value: 'INVENTED-0001' };
  const stored = hashOf(listed, keys, values);
  assert.equal(stored.length, 33);
  assert.equal(isHashOf(stored, listed, keys, values), true);

  // The list keeps a copy of its own: what is done to the given one changes no hash.
  Object.assign(given, { versions: [version({ value: 'bytes' })] });
  assert.deepEqual(hashOf(listed, keys, values), stored);
  for (const held of [listed, listed.versions, ...listed.versions])
    assert.ok(Object.isFrozen(held));
  for (const { fields } of listed.versions) {
    for (const held of [fields, ...fields]) assert.ok(Object.isFrozen(held));
  }

  // One wrong purpose, and none of the list is taken.
  const inWrongList = purpose('right', version({ value: 'text' }));
  assert.equal(definePurposes([inWrongList, purpose('wrong')]).ok, false);
  const others: Record<string, unknown> = {
    'a copy of a listed one': { ...listed },
    'a deep copy of it': structuredClone(listed),
    'one behind a proxy': new Proxy(listed, {}),
    'one that inherits from it': Object.create(listed) as unknown,
    'the one that was given to the list': given,
    'one of another checked list': checked(given)[0],
    'one that no list has': purpose('listed', version({ value: 'text' })),
    'one of a list that was refused': inWrongList,
    'its name': 'listed',
    nothing: undefined,
    null: null,
  };
  for (const [what, other] of Object.entries(others)) {
    for (const act of [
      () => hashOf(other as Purpose, keys, values),
      () => ofList.hashesOf(other as Purpose, keys, values),
      () => ofList.shortOf(other as Purpose, keys, values),
      () => ofList.shortsOf(other as Purpose, keys, values),
      () => isHashOf(stored, other as Purpose, keys, values),
      () => isHashOf(new Uint8Array(), other as Purpose, keys, values),
    ]) {
      assert.equal(messageFrom(act), 'purpose: not one of the list', what);
    }
  }
});

test('keyed hash: the values are the fields of the purpose, each read once [ADR-053]', () => {
  const fields = [
    { name: 'constructor', form: 'text' },
    { name: 'amount', form: 'whole_number' },
  ] as const;
  const two = sample(version({}, { fields }));
  const good = { constructor: 'INVENTED-0001', amount: 5 };
  const expected = hashOf(two, keys, good);
  const refusal = (values: unknown): string =>
    messageFrom(() => hashOf(two, keys, values as Values));
  const withoutPrototype = Object.assign(Object.create(null) as object, good);
  assert.deepEqual(hashOf(two, keys, withoutPrototype), expected);

  assert.equal(refusal({ ...good, constructor: 5 }), 'sample constructor: not a text');
  assert.equal(
    refusal({ ...good, amount: undefined }),
    'sample amount: not a whole number of 64 bits',
  );
  // Every object inherits something of this name: it is not a value that was given.
  assert.equal(refusal({ amount: 5 }), 'sample constructor: missing');
  assert.equal(refusal({ constructor: 'a' }), 'sample amount: missing');
  assert.equal(refusal({ ...good, other: 'a' }), 'sample: a value that is no field of it');
  assert.equal(refusal({ ...good, other: undefined }), 'sample: a value that is no field of it');

  // A field that answers differently the second time is not asked at all.
  let asked = 0;
  const computed = Object.defineProperty({ ...good }, 'amount', {
    enumerable: true,
    get: () => (asked += 1),
  });
  const noPlainObject: unknown[] = [
    computed,
    Object.defineProperty({ ...good }, 'amount', { enumerable: false }),
    Object.create(good),
    Object.assign(Object.create({}) as object, good),
    { ...good, [Symbol('amount')]: 5 },
    Object.assign([], good),
    new Map(Object.entries(good)),
    new Proxy(good, {
      ownKeys: () => {
        throw new Error('INVENTED-0001');
      },
    }),
    'INVENTED-0001',
    null,
    undefined,
  ];
  for (const values of noPlainObject) {
    assert.equal(refusal(values), 'sample: its values are no plain object');
  }
  assert.equal(asked, 0);

  // Nor does one pass for a value because every object has come to inherit a `value`.
  const everyObject = Object.prototype as unknown as Record<string, unknown>;
  try {
    everyObject.value = 5;
    assert.equal(refusal(computed), 'sample: its values are no plain object');
    assert.deepEqual(hashOf(two, keys, good), expected);
  } finally {
    delete everyObject.value;
  }
  assert.equal(asked, 0);

  // Also for several versions: one that changes its answer is hashed with the first alone.
  const twins = sample(version({ value: 'text' }), version({ value: 'text' }));
  let read = 0;
  const changing = new Proxy(
    { value: '' },
    {
      getOwnPropertyDescriptor: (target, name) => {
        target.value = `answer ${String((read += 1))}`;
        return Reflect.getOwnPropertyDescriptor(target, name);
      },
    },
  );
  assert.deepEqual(hashesOf(twins, keys, changing), hashesOf(twins, keys, { value: 'answer 1' }));
  assert.equal(read, 1);
});

test('keyed hash: a stored hash says which key and form made it [ADR-053]', () => {
  const values = { value: 'INVENTED-0001' };
  const [first, third] = hashesOf(three, threeKeys, values) as [Uint8Array, Uint8Array];
  assert.deepEqual([first, third].map(versionOf), [1, 3]);
  assert.deepEqual(shortsOf(three, threeKeys, values).map(versionOf), [1, 3]);
  assert.deepEqual([first.length, shortOf(three, threeKeys, values).length], [33, 8]);
  const last = sample(...Array.from({ length: 255 }, () => version({ value: 'text' })));
  assert.equal(versionOf(hashOf(last, keys, values)), 255);
  assert.equal(versionOf(new Uint8Array(33)), 0);
  for (const length of [0, 1, 7, 9, 32, 34]) {
    const message = messageFrom(() => versionOf(new Uint8Array(length).fill(1)));
    assert.equal(message, 'stored hash: not of 33 bytes, nor of 8');
  }
  const noBytes: unknown[] = [
    saying(new Uint8Array(9), 33),
    undefined,
    'a'.repeat(33),
    Array.from(first),
    new Uint16Array(33),
  ];
  for (const wrong of noBytes) {
    assert.throws(() => versionOf(wrong as Uint8Array), /^TypeError: stored hash: not of 33/);
  }

  // Made again under the version that the hash names, and under no other.
  assert.equal(isHashOf(first, three, threeKeys, values), true);
  assert.equal(isHashOf(third, three, threeKeys, values), true);
  assert.equal(isHashOf(Buffer.from(first), three, threeKeys, values), true);
  assert.equal(isHashOf(first, three, threeKeys, { value: 'INVENTED-0002' }), false);
  assert.equal(
    isHashOf(first, three, () => secondKey, values),
    false,
  );
  for (const [index, byte] of third.entries()) {
    const turned = third.with(index, byte ^ 1);
    assert.equal(isHashOf(turned, three, threeKeys, values), false, String(index));
  }
  // The byte is in the sub-key as well: a hash with the label of another version is false.
  const twins = sample(version({ value: 'text' }), version({ value: 'text' }));
  const [older] = hashesOf(twins, keys, values) as [Uint8Array];
  assert.equal(isHashOf(older, twins, keys, values), true);
  assert.equal(isHashOf(older.with(0, 2), twins, keys, values), false);

  // Of a version the purpose does not have, or of another length or kind: no error.
  const wrong: unknown[] = [
    first.with(0, 0),
    first.with(0, 4),
    first.with(0, 255),
    first.subarray(0, 32),
    saying(first.slice(0, 32), 33),
    saying(first.slice(), 33),
    Uint8Array.of(...first, 0),
    shortOf(three, threeKeys, values),
    new Uint8Array(),
    Array.from(first),
    hex(first),
    undefined,
  ];
  for (const stored of wrong) {
    assert.equal(isHashOf(stored as Uint8Array, three, threeKeys, values), false);
    // Nor is a key asked for: there is no version to have one.
    assert.equal(
      isHashOf(stored as Uint8Array, three, () => undefined, values),
      false,
    );
  }
});

test('keyed hash: under several live versions a value has one hash each, the oldest first [ADR-053]', () => {
  const values = { value: 'INVENTED-0001' };
  // While every version is live, each hash as one that has this version alone would show it.
  const allLive = sample(...threeVersions.map((one) => ({ ...one, live: true })));
  const [first, second, third] = hashesOf(allLive, threeKeys, values) as [
    Uint8Array,
    Uint8Array,
    Uint8Array,
  ];
  assert.deepEqual([first[0], second[0], third[0]], [1, 2, 3]);
  assert.deepEqual(hashOf(allLive, threeKeys, values), third);

  // The middle one is no longer live: no new hash, no lookup, but its old rows are checked.
  assert.deepEqual(hashesOf(three, threeKeys, values), [first, third]);
  assert.deepEqual(hashOf(three, threeKeys, values), third);
  assert.deepEqual(shortsOf(three, threeKeys, values), [first.slice(0, 8), third.slice(0, 8)]);
  assert.deepEqual(shortOf(three, threeKeys, values), third.slice(0, 8));
  assert.equal(isHashOf(second, three, threeKeys, values), true);
  assert.equal(isHashOf(second, three, threeKeys, { value: 'another' }), false);
  assert.equal(isHashOf(second, three, without(2), values), false);
  // The newest that is live, when the last is not.
  const lastRetired = sample(...threeVersions.map((one, index) => ({ ...one, live: index !== 2 })));
  assert.deepEqual(hashOf(lastRetired, threeKeys, values), second);

  // Each version asks for its own key, and one that is not needed is not asked for.
  const askedBy = (act: (given: HashKeys) => unknown): number[] => {
    const asked: number[] = [];
    act((keyVersion) => {
      asked.push(keyVersion);
      return threeKeys(keyVersion);
    });
    return asked;
  };
  assert.deepEqual(
    askedBy((given) => hashesOf(three, given, values)),
    [1, 3],
  );
  assert.deepEqual(
    askedBy((given) => hashOf(three, given, values)),
    [3],
  );
  assert.deepEqual(
    askedBy((given) => isHashOf(second, three, given, values)),
    [2],
  );

  // A key that is missing is missing: nothing is hashed under another.
  const none = 'no key was given';
  const refusals: [() => unknown, string][] = [
    [() => hashOf(three, without(3), values), `sample key version 3: ${none}`],
    [() => shortOf(three, without(3), values), `sample key version 3: ${none}`],
    [() => hashesOf(three, without(1), values), `sample key version 1: ${none}`],
    [() => hashesOf(three, without(3), values), `sample key version 3: ${none}`],
    [() => shortsOf(three, without(1), values), `sample key version 1: ${none}`],
    [() => isHashOf(first, three, without(1), values), `sample key version 1: ${none}`],
  ];
  for (const [act, message] of refusals) assert.equal(messageFrom(act), message);
  assert.deepEqual(hashOf(three, without(1), values), third);
});

test('keyed hash: a key has 32 bytes, or nothing is hashed [ADR-053]', () => {
  const values = { value: 'INVENTED-0001' };
  const expected = hashOf(text, () => firstKey, values);
  assert.deepEqual(
    hashOf(text, () => Buffer.from(firstKey), values),
    expected,
  );
  assert.deepEqual(
    hashOf(text, () => createSecretKey(firstKey), values),
    expected,
  );
  // The key that was given is as it was, and is not kept: the next one counts.
  const given = Uint8Array.from(firstKey);
  hashOf(text, () => given, values);
  assert.deepEqual(given, firstKey);
  assert.notDeepEqual(
    hashOf(text, () => given.fill(9), values),
    expected,
  );

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const secretKey = createSecretKey(firstKey);
  const wrong: unknown[] = [
    ofSize(createSecretKey(firstKey.subarray(0, 16))),
    // The platform ends the whole process when it is given one of these for a secret key.
    ofSize(generateKeyPairSync('ed25519').privateKey),
    new Proxy(secretKey, {}),
    Object.create(KeyObject.prototype),
    ofSize(Object.create(KeyObject.prototype) as KeyObject),
    Object.create(Object.getPrototypeOf(secretKey) as object),
    Object.create(secretKey),
    createSecretKey(firstKey.subarray(0, 16)),
    firstKey.subarray(1),
    saying(Uint8Array.of(1, 2, 3), 32),
    Uint8Array.of(...firstKey, 0),
    new Uint8Array(),
    createSecretKey(firstKey.subarray(1)),
    publicKey,
    privateKey,
    hex(firstKey),
    Array.from(firstKey),
    Uint16Array.from(firstKey),
    null,
    Promise.resolve(firstKey),
  ];
  for (const key of wrong) {
    const act = (): unknown => hashOf(text, () => key as KeyObject, values);
    assert.equal(messageFrom(act), 'sample key version 1: not a key of 32 bytes');
  }
  const failing = (): never => {
    throw new Error(`the key ${hex(firstKey)} is locked`);
  };
  for (const act of [
    () => hashOf(text, failing, values),
    () => hashesOf(text, undefined as unknown as HashKeys, values),
    () => isHashOf(expected, text, failing, values),
  ]) {
    assert.equal(messageFrom(act), 'sample key version 1: the key could not be had');
  }
});

test('keyed hash: a key that calls itself a secret one is refused, and ends no process [ADR-053]', () => {
  // In a program of its own: the platform ends the whole process when it is given one.
  const program = `
    import { createSecretKey, generateKeyPairSync } from 'node:crypto';
    import { hashOf, isHashOf, sample, version } from './test-support/samples.ts';
    const text = sample(version({ value: 'text' }));
    const values = { value: 'INVENTED-0001' };
    const stored = hashOf(text, () => new Uint8Array(32).fill(7), values);
    const secretKeys = Object.getPrototypeOf(createSecretKey(new Uint8Array(32)));
    const curve = generateKeyPairSync('ed25519');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    for (const other of [curve.privateKey, curve.publicKey, rsa.privateKey]) {
      const key = Object.setPrototypeOf(other, secretKeys);
      for (const act of [
        () => hashOf(text, () => key, values),
        () => isHashOf(stored, text, () => key, values),
      ]) {
        try {
          act();
          console.log('taken');
        } catch (error) {
          console.log(String(error));
        }
      }
    }
  `;
  const { status, stdout } = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', program],
    { cwd: import.meta.dirname, encoding: 'utf8' },
  );
  assert.equal(status, 0);
  assert.deepEqual(
    stdout.trim().split('\n'),
    new Array<string>(6).fill('TypeError: sample key version 1: not a key of 32 bytes'),
  );
});

test('keyed hash: each result is a new one [ADR-053]', () => {
  const values = { value: 'INVENTED-0001' };
  for (const act of [
    () => hashOf(text, keys, values),
    () => shortOf(text, keys, values),
    () => (hashesOf(text, keys, values) as [Uint8Array])[0],
    () => (shortsOf(text, keys, values) as [Uint8Array])[0],
  ]) {
    const result = act();
    const before = hex(result);
    // Bytes of its own: a view of shared ones would show the values beside them.
    assert.equal(Object.getPrototypeOf(result), Uint8Array.prototype);
    assert.equal(result.buffer.byteLength, result.length);
    result.fill(0);
    assert.equal(hex(act()), before);
  }
});

test('keyed hash: an error names no key and no value [NFR-KEY-01]', () => {
  const secret = 'INVENTED-SECRET-VALUE';
  const several = sample(
    version({ word: 'text', id: 'uuid', content: 'bytes', count: 'whole_number' }),
  );
  const good = { word: secret, id: uuid, content: Buffer.from(secret), count: 987654321 };
  const short = firstKey.subarray(1);
  const act: (() => unknown)[] = [
    () => hashOf(several, keys, { ...good, word: `${secret}\ud83e` }),
    () => hashOf(several, keys, { ...good, id: secret }),
    () => hashOf(several, keys, { ...good, content: secret }),
    () => hashOf(several, keys, { ...good, count: 987654321.5 }),
    () => hashOf(several, keys, { ...good, [secret]: secret }),
    () => hashOf(several, keys, { word: secret }),
    () => hashOf(several, keys, secret as unknown as Values),
    () => hashOf(several, () => undefined, good),
    () => hashOf(several, () => short, good),
    () => hashOf(several, () => ofSize(createSecretKey(short)), good),
    () => hashOf(several, () => new Proxy(createSecretKey(short), {}), good),
    () => hashOf(several, () => Object.create(KeyObject.prototype) as KeyObject, good),
    () =>
      hashOf(
        several,
        () => {
          throw new Error(hex(firstKey));
        },
        good,
      ),
    () => hashOf({ ...purpose(secret, version({ value: 'text' })) }, keys, good),
    () => versionOf(Buffer.from(secret)),
  ];
  const errors = act.map((one) => {
    try {
      one();
    } catch (error) {
      return error as Error;
    }
    return assert.fail('nothing was thrown');
  });
  assert.deepEqual(
    errors.map(({ message }) => message),
    [
      'sample word: not a text',
      'sample id: not a uuid',
      'sample content: not bytes',
      'sample count: not a whole number of 64 bits',
      'sample: a value that is no field of it',
      'sample id: missing',
      'sample: its values are no plain object',
      'sample key version 1: no key was given',
      ...new Array<string>(4).fill('sample key version 1: not a key of 32 bytes'),
      'sample key version 1: the key could not be had',
      'purpose: not one of the list',
      'stored hash: not of 33 bytes, nor of 8',
    ],
  );
  // Nor does anything else that the error carries.
  const guarded = [secret, hex(Buffer.from(secret)), '987654321', uuid, hex(short)];
  guarded.push(Buffer.from(short).toString('base64'), '02, 03, 04', '2, 3, 4');
  for (const error of errors) {
    const shown = inspect(error, { depth: null, showHidden: true });
    for (const one of guarded) assert.ok(!shown.includes(one), error.message);
  }
});
