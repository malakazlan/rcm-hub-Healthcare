import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  createDecipheriv,
  createPrivateKey,
  createSecretKey,
  generateKeyPairSync,
  hkdfSync,
  KeyObject,
} from 'node:crypto';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { protectWith } from './field.ts';
import {
  keyVersionOf,
  protect,
  protectText,
  reveal,
  revealText,
  type DataKeys,
  type Place,
} from './index.ts';
import { placeBytes } from './place.ts';
import { place, refusedAs, refusedWith, thrownBy, uuid } from './test-support/samples.ts';
import { firstKey, hex, keys, secondKey, unhex, vectors } from './test-support/vectors.ts';

const limit = 1_048_576;
const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));
const value = utf8('INVENTED-0001');

/** The place with one part missing. */
const without = (part: keyof Place): Place =>
  Object.fromEntries(Object.entries(place).filter(([name]) => name !== part)) as unknown as Place;

/** Every part of a place changed alone. */
const elsewhere: Record<string, Place> = {
  firm: { ...place, firm: uuid('0b') },
  table: { ...place, table: 'audit.identity_record_versions' },
  column: { ...place, column: 'display_referenc' },
  row: { ...place, row: uuid('32') },
  'row of bytes': { ...place, row: utf8(uuid('31')) },
  'extra added': { ...place, extra: Uint8Array.of(0) },
};

test('protected field: a value is stored as its format says, and read back [ADR-021]', () => {
  // The first vector, part by part, opened without the package.
  const salt = '404142434445464748494a4b4c4d4e4f';
  const nonce = 'a0a1a2a3a4a5a6a7a8a9aaab';
  const sealed = 'c9c683e30b61c376b13bd704e0' + 'ec1fbd8cf10b50df6058bc1aa90141d9';
  const known = unhex(['01', '01', salt, nonce, sealed].join(''));
  assert.deepEqual(vectors[0]?.stored, known);
  const additional = [
    '01' + '01', // the format, the key version
    '0193a00000007000800000000000000a', // the firm
    '0000001d' + '61756469742e6964656e746974795f7265636f72645f76657273696f6e',
    '00000011' + '646973706c61795f7265666572656e6365', // display_reference
    '00000010' + '0193a000000070008000000000000031', // the row
    '00000000', // no extra
  ].join('');
  assert.equal('0101' + hex(placeBytes(place)), additional);
  const full: Place = {
    ...place,
    table: 't'.repeat(200),
    column: 'c'.repeat(200),
    row: new Uint8Array(200).fill(0xaa),
    extra: new Uint8Array(200).fill(0xee),
  };
  const fullParts = ['74', '63', 'aa', 'ee'].map((byte) => '000000c8' + byte.repeat(200));
  assert.equal(hex(placeBytes(full)), ['0193a00000007000800000000000000a', ...fullParts].join(''));
  const subKey = hkdfSync('sha256', firstKey, unhex(salt), 'rcm.protected-field.1', 32);
  const decipher = createDecipheriv('aes-256-gcm', new Uint8Array(subKey), unhex(nonce));
  decipher.setAAD(unhex(additional));
  decipher.setAuthTag(known.subarray(-16));
  const opened =
    decipher.update(known.subarray(30, -16), undefined, 'utf8') + decipher.final('utf8');
  assert.equal(opened, 'Invented name');
  assert.equal(revealText(keys, place, known), 'Invented name');

  for (const length of [0, 1, 200, limit]) {
    const given = new Uint8Array(length).fill(0xa5);
    const stored = protect(keys, 1, place, given);
    assert.equal(stored.length, length + 46);
    assert.deepEqual([...stored.subarray(0, 2)], [1, 1]);
    assert.deepEqual(reveal(keys, place, stored), given);
  }
  refusedWith('value: more than 1048576 bytes', () =>
    protect(keys, 1, place, new Uint8Array(limit + 1)),
  );
  refusedWith('value: more than 1048576 bytes', () =>
    protectText(keys, 1, place, 'é'.repeat(limit / 2) + 'a'),
  );
});

test('protected field: the same value is never stored as the same bytes [ADR-021]', () => {
  const written = Array.from({ length: 1000 }, () => protect(keys, 1, place, value));
  const different = (from: number, to?: number): number =>
    new Set(written.map((stored) => hex(stored.subarray(from, to)))).size;
  assert.equal(different(0), 1000);
  assert.equal(different(2, 18), 1000); // the salts
  assert.equal(different(18, 30), 1000); // the nonces
  assert.equal(different(30), 1000);
  for (const stored of written) assert.deepEqual(reveal(keys, place, stored), value);
});

test('protected field: a value read as another field, row, table or firm is refused [ADR-021]', () => {
  const stored = protect(keys, 1, place, value);
  for (const [part, other] of Object.entries(elsewhere)) {
    refusedAs('not_this_field', () => reveal(keys, other, stored), part);
    // The other place is a right one: what is written there opens there, and not here.
    const there = protect(keys, 1, other, value);
    assert.deepEqual(reveal(keys, other, there), value, part);
    refusedAs('not_this_field', () => reveal(keys, place, there), part);
  }
  assert.deepEqual(reveal(keys, { ...place }, stored), value);

  // The same letters with their boundary elsewhere, for each pair of neighbours.
  const boundaries: [Place, Place][] = [
    [
      { ...place, table: 'ab', column: 'c' },
      { ...place, table: 'a', column: 'bc' },
    ],
    [
      { ...place, column: 'ab', row: utf8('c') },
      { ...place, column: 'a', row: utf8('bc') },
    ],
    [
      { ...place, row: utf8('ab'), extra: utf8('c') },
      { ...place, row: utf8('a'), extra: utf8('bc') },
    ],
    [
      { ...place, extra: Uint8Array.of(1) },
      { ...place, extra: Uint8Array.of(2) },
    ],
    [
      { ...place, extra: Uint8Array.of(1) },
      { ...place, extra: Uint8Array.of(1, 0) },
    ],
  ];
  // A name is bound as it is given: no two that differ are taken for the same.
  for (const [one, other] of [
    ['\u00e9', 'e\u0301'],
    ['Ab', 'ab'],
    ['ab ', 'ab'],
    [' ab', 'ab'],
  ] as const) {
    boundaries.push(
      [
        { ...place, table: one },
        { ...place, table: other },
      ],
      [
        { ...place, column: one },
        { ...place, column: other },
      ],
    );
  }
  for (const [one, other] of boundaries) {
    const written = protect(keys, 1, one, value);
    assert.deepEqual(reveal(keys, one, written), value);
    refusedAs('not_this_field', () => reveal(keys, other, written));
    const there = protect(keys, 1, other, value);
    refusedAs('not_this_field', () => reveal(keys, one, there));
  }

  // A uuid is its 16 bytes, however it is written, and an extra of no bytes is none.
  assert.deepEqual(reveal(keys, { ...place, firm: uuid('0a').toUpperCase() }, stored), value);
  const rowBytes = unhex('0193a000000070008000000000000031');
  assert.deepEqual(reveal(keys, { ...place, row: rowBytes }, stored), value);
  assert.deepEqual(reveal(keys, { ...place, row: uuid('31').toUpperCase() }, stored), value);
  assert.deepEqual(reveal(keys, { ...place, extra: new Uint8Array() }, stored), value);
});

test('protected field: two firms with the same place read each their own [ADR-021]', () => {
  const ofFirst: DataKeys = () => firstKey;
  const ofSecond: DataKeys = () => secondKey;
  const second = { ...place, firm: uuid('0b') };
  const [one, two] = [protect(ofFirst, 1, place, value), protect(ofSecond, 1, second, value)];
  assert.deepEqual(reveal(ofFirst, place, one), value);
  assert.deepEqual(reveal(ofSecond, second, two), value);
  for (const asked of [place, second]) {
    refusedAs('not_this_field', () => reveal(ofSecond, asked, one));
    refusedAs('not_this_field', () => reveal(ofFirst, asked, two));
  }
});

test('protected field: a value is read with the key version it names [ADR-021]', () => {
  const asked: number[] = [];
  const noting: DataKeys = (keyVersion) => {
    asked.push(keyVersion);
    return keys(keyVersion);
  };
  const [first, second] = [protect(noting, 1, place, value), protect(noting, 2, place, value)];
  assert.deepEqual(asked, [1, 2]);
  assert.deepEqual([keyVersionOf(first), keyVersionOf(second)], [1, 2]);
  assert.deepEqual(reveal(noting, place, first), value);
  assert.deepEqual(reveal(noting, place, second), value);
  assert.deepEqual(asked, [1, 2, 1, 2]);

  // Under every version, the last one too.
  const last = protect(() => firstKey, 255, place, value);
  assert.equal(keyVersionOf(last), 255);
  assert.deepEqual(
    reveal(() => firstKey, place, last),
    value,
  );

  // The version is changed to another that has a key, even the very same key.
  const changed = Uint8Array.from(first).fill(2, 1, 2);
  refusedAs('not_this_field', () => reveal(keys, place, changed));
  refusedAs('not_this_field', () => reveal(() => firstKey, place, changed));

  // A key that is missing is missing: nothing is written or read under another.
  const missing =
    (gone: number): DataKeys =>
    (keyVersion) =>
      keyVersion === gone ? undefined : keys(keyVersion);
  for (const gone of [1, 2]) {
    const stored = gone === 1 ? first : second;
    refusedAs('no_key', () => reveal(missing(gone), place, stored));
    refusedAs('no_key', () => protect(missing(gone), gone, place, value));
    refusedAs('no_key', () => protectText(missing(gone), gone, place, 'INVENTED'));
    refusedAs('no_key', () => revealText(missing(gone), place, stored));
    assert.deepEqual(reveal(missing(3 - gone), place, stored), value);
  }

  for (const wrong of [0, 256, -1, 1.5, NaN, '1' as unknown as number]) {
    asked.length = 0;
    refusedWith('key version: not a whole number from 1 to 255', () =>
      protect(noting, wrong, place, value),
    );
    assert.deepEqual(asked, []);
  }
});

test('protected field: a changed byte anywhere is refused [SR-P3-019]', () => {
  const sameKey: DataKeys = () => firstKey;
  const stored = protect(sameKey, 1, place, value);
  for (let at = 0; at < stored.length; at += 1) {
    for (let bit = 0; bit < 8; bit += 1) {
      const changed = Uint8Array.from(stored);
      changed[at] = (changed[at] ?? 0) ^ (1 << bit);
      const noFormat = at === 0 || (at === 1 && changed[at] === 0);
      refusedAs(
        noFormat ? 'malformed' : 'not_this_field',
        () => reveal(sameKey, place, changed),
        `byte ${String(at)}, bit ${String(bit)}`,
      );
    }
  }
  assert.deepEqual(reveal(sameKey, place, stored), value);
  refusedAs('not_this_field', () => reveal(keys, place, Uint8Array.of(...stored, 0)));
  refusedAs('not_this_field', () => reveal(keys, place, stored.subarray(0, -1)));
  // What is no more than a tag still has to be the right one.
  const empty = protect(keys, 1, place, new Uint8Array());
  assert.deepEqual(reveal(keys, place, empty), new Uint8Array());
  // Turned, not set: a byte that is set to a value is unchanged whenever it held that value.
  const turned = Uint8Array.from(empty, (byte, at) =>
    at === empty.length - 1 ? byte ^ 0xff : byte,
  );
  refusedAs('not_this_field', () => reveal(keys, place, turned));
});

test('protected field: bytes of another form are no stored value [ADR-021]', () => {
  const stored = protect(keys, 1, place, value);
  const wrong: Record<string, unknown> = {
    'no bytes': new Uint8Array(),
    'one byte': Uint8Array.of(1),
    '45 bytes': stored.subarray(0, 45),
    'format 0': Uint8Array.from(stored).fill(0, 0, 1),
    'format 2': Uint8Array.from(stored).fill(2, 0, 1),
    'key version 0': Uint8Array.from(stored).fill(0, 1, 2),
    'longer than any': new Uint8Array(limit + 47).fill(1, 0, 2),
    'other numbers': Uint16Array.from(stored),
    'other numbers that say they are bytes': Object.setPrototypeOf(
      Uint16Array.from(stored),
      Uint8Array.prototype,
    ) as unknown,
    'a forged length': Object.defineProperty(Uint8Array.from(stored), 'length', { value: 46 }),
    'a length that throws': Object.defineProperty(Uint8Array.from(stored), 'length', {
      get: () => assert.fail(hex(stored)),
    }),
    'a proxy': new Proxy(stored, {}),
    'a list': Array.from(stored),
    'a text': hex(stored),
    nothing: null,
  };
  for (const [what, bytes] of Object.entries(wrong)) {
    for (const act of [
      () => reveal(keys, place, bytes as Uint8Array),
      () => revealText(keys, place, bytes as Uint8Array),
      () => keyVersionOf(bytes as Uint8Array),
    ]) {
      refusedAs('malformed', act, what);
    }
  }
  // The longest one there is, though it does not open, has the form.
  const longest = new Uint8Array(limit + 46).fill(1, 0, 2);
  assert.equal(keyVersionOf(longest), 1);
  refusedAs('not_this_field', () => reveal(keys, place, longest));

  // A view into other bytes is read where it lies, as a database driver gives it.
  const around = new Uint8Array(stored.length + 20).fill(7);
  around.set(stored, 9);
  assert.deepEqual(reveal(keys, place, around.subarray(9, 9 + stored.length)), value);
  assert.deepEqual(reveal(keys, place, Buffer.from(around.buffer, 9, stored.length)), value);
});

test('protected field: a key has 32 bytes, or nothing is written or read [ADR-021]', () => {
  const stored = protect(keys, 1, place, value);
  for (const good of [
    createSecretKey(firstKey),
    Buffer.from(firstKey),
    Uint8Array.of(9, ...firstKey, 9).subarray(1, 33),
  ]) {
    assert.deepEqual(
      reveal(() => good, place, stored),
      value,
    );
    assert.deepEqual(
      reveal(
        keys,
        place,
        protect(() => good, 1, place, value),
      ),
      value,
    );
  }

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  // The platform ends the whole process when it is given some of these for a secret key.
  const ofSize = (key: KeyObject): KeyObject =>
    Object.defineProperty(key, 'symmetricKeySize', { value: 32 });
  const secretKey = createSecretKey(firstKey);
  const wrong: unknown[] = [
    ofSize(createSecretKey(firstKey.subarray(0, 16))),
    Object.create(KeyObject.prototype),
    ofSize(Object.create(KeyObject.prototype) as KeyObject),
    Object.create(Object.getPrototypeOf(secretKey) as object),
    Object.create(secretKey),
    new Proxy(secretKey, {}),
    ofSize(generateKeyPairSync('ed25519').privateKey),
    firstKey.subarray(1),
    Uint8Array.of(...firstKey, 0),
    new Uint8Array(),
    Object.defineProperty(Uint8Array.of(1, 2, 3), 'length', { value: 32 }),
    createSecretKey(firstKey.subarray(1)),
    privateKey,
    createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' })),
    publicKey,
    hex(firstKey),
    Array.from(firstKey),
    Uint16Array.from(firstKey),
    null,
    Promise.resolve(firstKey),
  ];
  for (const key of wrong) {
    const given: DataKeys = () => key as KeyObject;
    refusedWith('data key: not a key of 32 bytes', () => protect(given, 1, place, value));
    refusedWith('data key: not a key of 32 bytes', () => reveal(given, place, stored));
  }
  const failing: DataKeys = () => {
    throw new Error(`the key ${hex(firstKey)} is locked`);
  };
  for (const act of [
    () => protect(failing, 1, place, value),
    () => reveal(failing, place, stored),
    () => reveal(undefined as unknown as DataKeys, place, stored),
  ]) {
    refusedAs('no_key', act);
  }
});

test('protected field: a key that calls itself a secret one is refused, and ends no process [ADR-021]', () => {
  // In a program of its own: the platform ends the whole process when it is given one.
  const program = `
    import { createSecretKey, generateKeyPairSync } from 'node:crypto';
    import { protect, reveal } from './index.ts';
    import { place } from './test-support/samples.ts';
    import { keys } from './test-support/vectors.ts';
    const stored = protect(keys, 1, place, Uint8Array.of(1));
    const secretKeys = Object.getPrototypeOf(createSecretKey(new Uint8Array(32)));
    const curve = generateKeyPairSync('ed25519');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    for (const other of [curve.privateKey, curve.publicKey, rsa.privateKey]) {
      const key = Object.setPrototypeOf(other, secretKeys);
      for (const act of [
        () => protect(() => key, 1, place, Uint8Array.of(1)),
        () => reveal(() => key, place, stored),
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
    new Array<string>(6).fill('TypeError: data key: not a key of 32 bytes'),
  );
});

test('protected field: a text is read back as it was written, or refused [ADR-021]', () => {
  for (const text of [
    '',
    'Invented name',
    'Ångström 架空 🧪',
    '\ufeffwith a mark',
    'a\0b',
    'e\u0301',
  ]) {
    const stored = protectText(keys, 1, place, text);
    assert.equal(revealText(keys, place, stored), text);
    assert.deepEqual(reveal(keys, place, stored), utf8(text));
  }
  for (const wrong of ['half \ud83e', '\udd2a half', 7, null, value]) {
    refusedWith('text: not a well-formed text', () => protectText(keys, 1, place, wrong as string));
  }
  for (const bytes of ['ff', '41c3', 'c0af', 'eda0be', 'f4908080']) {
    const stored = protect(keys, 1, place, unhex(bytes));
    refusedAs('not_text', () => revealText(keys, place, stored), bytes);
    assert.deepEqual(reveal(keys, place, stored), unhex(bytes));
  }
});

test('protected field: a place of the wrong form is refused [ADR-021]', () => {
  const stored = protect(keys, 1, place, value);
  // It is refused before a key is asked for: this one would end in another error.
  const unasked: DataKeys = () => assert.fail('a key was asked for');
  const names = 'not a name of 1 to 200 bytes';
  const rows = 'not a uuid, nor a key of 1 to 200 bytes';
  const wrong: [string, unknown][] = [
    ['place firm: not a uuid', { ...place, firm: 'INVENTED' }],
    ['place firm: not a uuid', { ...place, firm: `${uuid('0a')}0` }],
    ['place firm: not a uuid', { ...place, firm: ` ${uuid('0a')}` }],
    ['place firm: not a uuid', { ...place, firm: uuid('0a').replaceAll('-', '') }],
    ['place firm: not a uuid', { ...place, firm: [uuid('0a')] }],
    ['place firm: not a uuid', without('firm')],
    [`place table: ${names}`, { ...place, table: '' }],
    [`place table: ${names}`, { ...place, table: 'é'.repeat(100) + 'a' }],
    [`place table: ${names}`, { ...place, table: 'half \ud83e' }],
    [`place table: ${names}`, { ...place, table: utf8('table') }],
    [`place column: ${names}`, { ...place, column: '' }],
    [`place column: ${names}`, { ...place, column: 'a'.repeat(201) }],
    [`place column: ${names}`, { ...place, column: undefined }],
    [`place row: ${rows}`, { ...place, row: 'claim/0007' }],
    [`place row: ${rows}`, { ...place, row: new Uint8Array() }],
    [`place row: ${rows}`, { ...place, row: new Uint8Array(201) }],
    [`place row: ${rows}`, { ...place, row: Uint16Array.of(1) }],
    [`place row: ${rows}`, { ...place, row: 7 }],
    ['place extra: not 0 to 200 bytes', { ...place, extra: 'INVENTED' }],
    ['place extra: not 0 to 200 bytes', { ...place, extra: new Uint8Array(201) }],
    // A caller that means to bind more and has nothing to bind is not one that binds nothing.
    ['place extra: not 0 to 200 bytes', { ...place, extra: undefined }],
    ['place: something that is no part of one', { ...place, extras: Uint8Array.of(1) }],
    ['place: something that is no part of one', { ...place, [Symbol('extra')]: 1 }],
    ['place: not a plain object', null],
    ['place: not a plain object', 'INVENTED'],
    ['place: not a plain object', new Map(Object.entries(place))],
    ['place: not a plain object', Object.create(place)],
    ['place: not a plain object', new Proxy(place, {})],
  ];
  for (const [message, given] of wrong) {
    refusedWith(message, () => protect(unasked, 1, given as Place, value));
    refusedWith(message, () => reveal(unasked, given as Place, stored));
  }
  for (const right of [
    { ...place, table: 'é'.repeat(100), column: 'a'.repeat(200) },
    { ...place, table: 'a', row: new Uint8Array(200), extra: new Uint8Array(200) },
    { ...place, row: Uint8Array.of(0) },
    Object.setPrototypeOf({ ...place }, null) as Place,
  ]) {
    assert.deepEqual(reveal(keys, right, protect(keys, 1, right, value)), value);
  }
  for (const bytes of [
    'INVENTED',
    Uint16Array.of(1),
    Array.from(value),
    null,
    new Proxy(value, {}),
  ]) {
    refusedWith('value: not bytes', () => protect(keys, 1, place, bytes as Uint8Array));
  }
});

test('protected field: a place is what it says itself, asked once [ADR-021]', () => {
  const stored = protect(keys, 1, place, value);
  let asked = 0;
  const answering = Object.defineProperty({ ...place }, 'row', {
    enumerable: true,
    get: () => {
      asked += 1;
      return uuid(asked === 1 ? '31' : '32');
    },
  });
  const hidden = Object.defineProperty({ ...place }, 'extra', { value: Uint8Array.of(1) });
  for (const wrong of [answering, hidden]) {
    refusedWith('place: something that is no part of one', () => protect(keys, 1, wrong, value));
    refusedWith('place: something that is no part of one', () => reveal(keys, wrong, stored));
  }
  assert.equal(asked, 0);

  // What every object inherits is no part of a place, nor makes up for a part that is missing.
  const everyObject = Object.prototype as { extra?: Uint8Array; row?: string };
  try {
    everyObject.extra = Uint8Array.of(1);
    everyObject.row = uuid('32');
    assert.deepEqual(reveal(keys, place, stored), value);
    assert.throws(() => protect(keys, 1, without('row'), value), /^TypeError: place row: /);
  } finally {
    delete everyObject.extra;
    delete everyObject.row;
  }
});

test('protected field: what was given can change later, and what was given back too [ADR-021]', () => {
  const given = Uint8Array.from(value);
  const row = utf8('claim/0007');
  const extra = Uint8Array.of(3);
  const there: Place = { ...place, row, extra };
  const right = (): Place => ({ ...place, row: utf8('claim/0007'), extra: Uint8Array.of(3) });
  const stored = protect(keys, 1, there, given);
  const before = hex(stored);
  given.fill(0);
  assert.equal(hex(stored), before);
  assert.deepEqual(reveal(keys, right(), stored), value);

  // Changed by the very function that gives the key, after all of it was checked.
  given.set(value);
  const changing: DataKeys = (keyVersion) => {
    given.fill(0);
    row.fill(0);
    extra.fill(0);
    there.table = 'another';
    return keys(keyVersion);
  };
  assert.deepEqual(reveal(keys, right(), protect(changing, 1, there, given)), value);
  const read = Uint8Array.from(stored);
  assert.deepEqual(
    reveal(
      (keyVersion) => {
        read.fill(0);
        return keys(keyVersion);
      },
      right(),
      read,
    ),
    value,
  );

  // Each result has bytes of its own: a view of shared ones would show those beside it.
  const key = Uint8Array.from(firstKey);
  for (const act of [
    () => protect(() => key, 1, place, value),
    () => protectText(() => key, 1, place, 'INVENTED'),
    () => reveal(() => key, right(), stored),
  ]) {
    const result = act();
    assert.equal(Object.getPrototypeOf(result), Uint8Array.prototype);
    assert.equal(result.buffer.byteLength, result.length);
    result.fill(0);
  }
  assert.deepEqual(reveal(keys, right(), stored), value);
  assert.deepEqual(key, firstKey);
});

test('protected field: the stored bytes and the errors tell nothing of the value [NFR-KEY-02]', () => {
  const secret = 'INVENTED-SECRET-VALUE';
  const stored = protectText(keys, 1, place, secret);
  assert.equal(Buffer.from(stored).includes(secret), false);
  assert.equal(Buffer.from(stored).includes(Buffer.from(firstKey)), false);

  // One error for every way in which bytes do not open, whichever it was.
  const changed = (at: number): Uint8Array => {
    const bytes = Uint8Array.from(stored);
    bytes[at] = (bytes[at] ?? 0) ^ 0xff;
    return bytes;
  };
  const unopened: (() => unknown)[] = [
    ...Object.values(elsewhere).map((other) => () => reveal(keys, other, stored)),
    () => reveal(() => secondKey, place, stored),
    () => revealText(() => createSecretKey(secondKey), place, stored),
    ...[1, 2, 18, 30, stored.length - 1].map(
      (at) => () => reveal(() => firstKey, place, changed(at)),
    ),
    () => reveal(keys, place, Uint8Array.of(...stored, 0)),
    () => reveal(keys, place, stored.subarray(0, -1)),
    () => reveal(keys, place, Uint8Array.from(stored).fill(2, 1, 2)),
  ];
  const told = (error: unknown): unknown => {
    assert.ok(error instanceof Error);
    const fields = Reflect.ownKeys(error).filter((name) => name !== 'stack');
    return [
      Object.getPrototypeOf(error),
      fields.map((name) => [name, Object.getOwnPropertyDescriptor(error, name)]),
      // The place in the package that it came from.
      error.stack?.split('\n').slice(0, 2),
    ];
  };
  const expected = told(thrownBy(unopened[0] ?? assert.fail()));
  for (const act of unopened) assert.deepEqual(told(thrownBy(act)), expected);

  const notText = protect(keys, 1, place, Uint8Array.of(...utf8(secret), 0xff));
  const locked: DataKeys = () => {
    throw new Error(`${hex(firstKey)} ${Buffer.from(firstKey).toString('base64')}`);
  };
  const errors = [
    ...unopened,
    () => reveal(() => undefined, place, stored),
    () => reveal(locked, place, stored),
    () => protectText(locked, 1, place, secret),
    () => protectText(() => undefined, 1, place, secret),
    () => reveal(() => firstKey.subarray(1), place, stored),
    () => protectText(() => createSecretKey(firstKey.subarray(1)), 1, place, secret),
    () => reveal(keys, place, stored.subarray(0, 45)),
    () => reveal(keys, place, Uint8Array.from(stored).fill(2, 0, 1)),
    () => reveal(keys, place, secret as unknown as Uint8Array),
    () => keyVersionOf(stored.subarray(0, 45)),
    () => revealText(keys, place, notText),
    () => protectText(keys, 1, place, `${secret}\ud83e`),
    () => protect(keys, 1, place, secret as unknown as Uint8Array),
    () => protect(keys, 1, place, Buffer.from(secret.repeat(limit / 16))),
    () => protectText(keys, secret as unknown as number, place, secret),
    () => protectText(keys, 1, secret as unknown as Place, secret),
    ...['firm', 'table', 'column', 'row', 'extra', secret].map(
      (part) => () =>
        protectText(keys, 1, { ...place, [part]: `${secret}\ud83e`.repeat(20) }, secret),
    ),
  ].map((act) => thrownBy(act));
  const kinds = new Set(errors.map((error) => (error as { kind?: string }).kind));
  assert.deepEqual(
    kinds,
    new Set(['not_this_field', 'no_key', undefined, 'malformed', 'not_text']),
  );
  const hiddenBytes = [firstKey, firstKey.subarray(1), secondKey, utf8(secret), stored, notText];
  const never = hiddenBytes
    .flatMap((bytes) => {
      const base64 = Buffer.from(bytes).toString('base64');
      return [
        hex(bytes),
        base64,
        base64.replace(/=+$/, ''),
        Buffer.from(bytes).toString('base64url'),
      ];
    })
    .concat(secret);
  for (const error of errors) {
    assert.ok(error instanceof Error);
    assert.equal(error.cause, undefined);
    const own = Reflect.ownKeys(error).map((name) => String(Reflect.get(error, name)));
    const shown = [...own, String(error), inspect(error, { showHidden: true, depth: null })];
    for (const text of shown) {
      for (const one of never) assert.equal(text.includes(one), false);
    }
  }
});

test('protected field: each vector opens to its value [ADR-021]', () => {
  assert.deepEqual(
    vectors.map(({ name }) => name),
    [
      'short_text',
      'empty_value',
      'another_alphabet',
      'row_of_bytes',
      'with_extra',
      'key_version_2',
      'names_as_given',
    ],
  );
  for (const { name, keyVersion, place: there, text, salt, nonce, stored } of vectors) {
    assert.equal(revealText(keys, there, stored), text, name);
    assert.equal(keyVersionOf(stored), keyVersion, name);
    const written = protectWith(keys, keyVersion, there, utf8(text), salt, nonce);
    assert.equal(hex(written), hex(stored), name);
  }
});

test('protected field: 10,000 values are written and read in under two seconds [ADR-021]', () => {
  const given = new Uint8Array(200).fill(7);
  const { user, system } = process.cpuUsage();
  for (let count = 0; count < 10_000; count += 1) {
    assert.equal(reveal(keys, place, protect(keys, 1, place, given)).length, 200);
  }
  // The time of this program, not that of others on the same machine.
  const used = process.cpuUsage({ user, system });
  assert.ok(used.user + used.system < 2_000_000, `${String(used.user + used.system)} microseconds`);
});
