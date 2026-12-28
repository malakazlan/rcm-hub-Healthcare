import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  createDecipheriv,
  createPrivateKey,
  createSecretKey,
  generateKeyPairSync,
  hkdfSync,
  KeyObject,
  randomBytes,
} from 'node:crypto';
import { test } from 'node:test';
import { inspect } from 'node:util';
import {
  KeyWrapError,
  rewrap,
  unwrap,
  wrap,
  wrappedBy,
  type About,
  type Kind,
  type Level,
  type Wrapping,
  type WrappingKeys,
} from './index.ts';
import { rows } from './table.ts';
import {
  boundByHand,
  counting,
  firm,
  headerByHand,
  hex,
  kindBytes,
  kinds,
  levelBytes,
  levels,
  practice,
  reference,
  refusedAs,
  refusedWith,
  sealedByHand,
  thrownBy,
  unhex,
  utf8,
  uuid,
} from './test-support/samples.ts';
import { keys, rewraps, vectors } from './test-support/vectors.ts';
import { rewrapWith, wrapWith } from './wrap.ts';

const key = counting(200);
const firmKey = counting(65);
const byFirm: Wrapping = { level: 'firm', version: 1, key: firmKey };
const byPractice: Wrapping = { level: 'practice', version: 1, key: counting(97) };
/** One key for every level and version, so that nothing but the format tells them apart. */
const anyKey: WrappingKeys = () => firmKey;
const unasked: WrappingKeys = () => assert.fail('a key was asked for');

const dataKey: About = { kind: 'data', firm, reference };
const objectOfFirm: About = { kind: 'object', firm, reference };
const objectOfPractice: About = { kind: 'object', firm, practice, reference };

/** The table of the format, written here a second time: kind, firm and practice give the level. */
const table: Record<string, Level> = {
  'platform, no firm, no practice': 'root',
  'firm, a firm, no practice': 'root',
  'practice, a firm, a practice': 'firm',
  'data, a firm, no practice': 'firm',
  'hash, a firm, no practice': 'firm',
  'platform_hash, no firm, no practice': 'platform',
  'object, a firm, a practice': 'practice',
  'object, a firm, no practice': 'firm',
  'object, no firm, no practice': 'platform',
  'secret, a firm, no practice': 'firm',
  'secret, no firm, no practice': 'platform',
  'audit_master, no firm, no practice': 'platform',
};

/** Every kind with and without a firm and a practice, with the level that wraps it, if any. */
const everyAbout = kinds.flatMap((kind) =>
  [false, true].flatMap((ofFirm) =>
    [false, true].map((ofPractice) => {
      const what = `${kind}, ${ofFirm ? 'a' : 'no'} firm, ${ofPractice ? 'a' : 'no'} practice`;
      const about: About = {
        kind,
        ...(ofFirm ? { firm } : {}),
        ...(ofPractice ? { practice } : {}),
        reference,
      };
      return { what, about, level: table[what] };
    }),
  ),
);

/** The same bytes with some bits of one of them turned. Turned, not set: they always differ. */
const turned = (bytes: Uint8Array, at: number, bits = 0xff): Uint8Array =>
  Uint8Array.from(bytes, (byte, index) => (index === at ? byte ^ bits : byte));

test('key wrap: a key is wrapped only by the level that may hold it [NFR-KEY-02]', () => {
  let allowed = 0;
  let refused = 0;
  for (const { what, about, level: right } of everyAbout) {
    for (const level of levels) {
      const wrapping: Wrapping = { level, version: 1, key: firmKey };
      // Made by hand, so that nothing but the table can refuse to open it.
      const stored = sealedByHand(firmKey, headerByHand(about.kind, level, 1), about, key);
      if (level === right) {
        allowed += 1;
        const written = wrap(wrapping, about, key);
        assert.deepEqual(unwrap(anyKey, about, written), key, what);
        assert.deepEqual(wrappedBy(written), { kind: about.kind, level, version: 1 }, what);
        assert.deepEqual(unwrap(anyKey, about, stored), key, what);
        assert.deepEqual(unwrap(anyKey, about, rewrap(anyKey, about, stored, wrapping)), key, what);
        continue;
      }
      refused += 1;
      refusedAs('not_allowed', () => wrap(wrapping, about, key), `${what}, by ${level}`);
      // Bytes that say another level than the table has are not what was asked for.
      refusedAs(
        right === undefined ? 'not_allowed' : 'not_this_key',
        () => unwrap(unasked, about, stored),
        `${what}, by ${level}`,
      );
      refusedAs(
        'not_allowed',
        () => rewrap(unasked, about, stored, wrapping),
        `${what}, again by ${level}`,
      );
    }
  }
  assert.deepEqual([allowed, refused], [12, 132]);

  // What is no kind or no level at all has no row either.
  for (const other of ['', 'Firm', 'toString', '__proto__', 0, null, undefined, ['data']]) {
    const about = { ...dataKey, kind: other as Kind };
    const wrapping = { ...byFirm, level: other as Level };
    refusedAs('not_allowed', () => wrap(byFirm, about, key));
    refusedAs('not_allowed', () => wrap(wrapping, dataKey, key));
    refusedAs('not_allowed', () => wrap(wrapping, about, key));
    const stored = wrap(byFirm, dataKey, key);
    refusedAs('not_this_key', () => unwrap(unasked, about, stored));
    refusedAs('not_allowed', () => rewrap(unasked, about, stored, byFirm));
    refusedAs('not_allowed', () => rewrap(unasked, dataKey, stored, wrapping));
  }
});

test('key wrap: each kind, firm and practice has one level in the table [NFR-KEY-02]', () => {
  // `unwrap` takes the level that is asked for from the table: two would make it a guess.
  const named = rows.map(
    ({ kind, firm: ofFirm, practice: ofPractice }) =>
      `${kind}, ${ofFirm ? 'a' : 'no'} firm, ${ofPractice ? 'a' : 'no'} practice`,
  );
  assert.equal(new Set(named).size, rows.length);
  assert.deepEqual(Object.fromEntries(rows.map(({ level }, at) => [named[at], level])), table);
});

test('key wrap: a wrapped key opens only as what it was wrapped as [ADR-021]', () => {
  // The vector of a practice's key, part by part, opened without the package.
  const salt = '060708090a0b0c0d0e0f101112131415';
  const nonce = '868788898a8b8c8d8e8f9091';
  const known = vectors.find(({ name }) => name === 'practice_by_firm') ?? assert.fail();
  assert.equal(hex(known.stored).slice(0, 66), ['01', '03', '03', '0001', salt, nonce].join(''));
  assert.equal(known.stored.length, 81);
  const bound = [
    '0000000e' + '72636d206b657920777261702031', // rcm key wrap 1
    '00000005' + '0103030001',
    '00000010' + '0193a00000007000800000000000000a',
    '00000010' + '0193a00000007000800000000000000b',
    '00000019' + '696e76656e7465642f70726163746963655f62795f6669726d', // invented/practice_by_firm
  ].join('');
  assert.equal(known.associatedData, bound);
  const subKey = new Uint8Array(hkdfSync('sha256', firmKey, unhex(salt), 'rcm key wrap 1', 32));
  const decipher = createDecipheriv('aes-256-gcm', subKey, unhex(nonce));
  decipher.setAAD(unhex(bound));
  decipher.setAuthTag(known.stored.subarray(65));
  const opened = Buffer.concat([decipher.update(known.stored.subarray(33, 65)), decipher.final()]);
  assert.deepEqual(Uint8Array.from(opened), known.key);

  // Each bit of the whole form, with a key at hand for whatever it says then.
  for (const about of [dataKey, objectOfPractice]) {
    const wrapping = about === dataKey ? byFirm : { ...byPractice, key: firmKey };
    const stored = wrap(wrapping, about, key);
    assert.equal(stored.length, 81);
    for (let at = 0; at < 81; at += 1) {
      for (let bit = 0; bit < 8; bit += 1) {
        const changed = turned(stored, at, 1 << bit);
        const [form, kind = 0, level = 0, high = 0, low = 0] = changed;
        const noForm =
          form !== 1 || kind < 1 || kind > 9 || level < 1 || level > 4 || high + low === 0;
        const what = `byte ${String(at)}, bit ${String(bit)}`;
        const reason = noForm ? 'malformed' : 'not_this_key';
        refusedAs(reason, () => unwrap(anyKey, about, changed), what);
        refusedAs(reason, () => rewrap(anyKey, about, changed, wrapping), what);
      }
    }
    assert.deepEqual(unwrap(anyKey, about, stored), key);
  }
});

test('key wrap: a header that is not what is asked for reaches no key [ADR-021]', () => {
  let asked = 0;
  const counted: WrappingKeys = () => {
    asked += 1;
    return firmKey;
  };
  const stored = wrap(byFirm, dataKey, key);
  const says = (kind: Kind, level: Level): Uint8Array =>
    Uint8Array.of(1, kindBytes[kind], levelBytes[level], ...stored.subarray(3));
  for (const kind of kinds) {
    for (const level of levels) {
      if (kind === 'data' && level === 'firm') continue;
      refusedAs('not_this_key', () => unwrap(counted, dataKey, says(kind, level)));
    }
  }
  for (const [at, value] of [
    [0, 0],
    [0, 2],
    [1, 0],
    [1, 10],
    [2, 0],
    [2, 5],
    [4, 0],
  ] as const) {
    const changed = Uint8Array.from(stored).fill(value, at, at + 1);
    refusedAs('malformed', () => unwrap(counted, dataKey, changed));
    refusedAs('malformed', () => wrappedBy(changed));
  }
  // The form comes before what is asked for, and that before the table.
  refusedAs('malformed', () =>
    unwrap(counted, { kind: 'data', reference }, stored.subarray(0, 80)),
  );
  refusedAs('not_this_key', () => unwrap(counted, { kind: 'hash', reference }, stored));
  refusedAs('not_allowed', () => unwrap(counted, { kind: 'data', reference }, stored));
  assert.equal(asked, 0);
  assert.deepEqual(unwrap(counted, dataKey, stored), key);
  assert.equal(asked, 1);

  // The header changed to just what is asked for, with the same key at hand: it is bound.
  const relabelled: [About, About, Level][] = [
    [dataKey, { ...dataKey, kind: 'hash' }, 'firm'],
    [objectOfFirm, dataKey, 'firm'],
    [objectOfFirm, objectOfPractice, 'practice'],
    [objectOfPractice, objectOfFirm, 'firm'],
    [objectOfPractice, { ...objectOfPractice, kind: 'practice' }, 'firm'],
    [{ kind: 'secret', reference }, { kind: 'audit_master', reference }, 'platform'],
  ];
  for (const [was, about, level] of relabelled) {
    const from = everyAbout.find(
      (one) =>
        one.about.kind === was.kind &&
        one.about.practice === was.practice &&
        one.about.firm === was.firm,
    )?.level;
    assert.ok(from);
    const old = wrap({ level: from, version: 1, key: firmKey }, was, key);
    const changed = Uint8Array.of(1, kindBytes[about.kind], levelBytes[level], ...old.subarray(3));
    refusedAs('not_this_key', () => unwrap(counted, about, changed));
  }
  for (const [at, value] of [
    [4, 2],
    [3, 1],
  ] as const) {
    const changed = Uint8Array.from(stored).fill(value, at, at + 1);
    refusedAs('not_this_key', () => unwrap(counted, dataKey, changed));
  }
  assert.equal(asked, 1 + relabelled.length + 2);
  // The kind alone, bound in the right header but sealed as another: only the tag can tell.
  const header = headerByHand('data', 'firm', 1);
  const other = sealedByHand(firmKey, headerByHand('hash', 'firm', 1), dataKey, key);
  refusedAs('not_this_key', () =>
    unwrap(anyKey, dataKey, Uint8Array.of(...header, ...other.subarray(5))),
  );
});

test("key wrap: another firm's or practice's name does not open it [SR-P4-046]", () => {
  const stored = wrap(byPractice, objectOfPractice, key);
  const elsewhere: Record<string, About> = {
    firm: { ...objectOfPractice, firm: uuid('0c') },
    practice: { ...objectOfPractice, practice: uuid('0c') },
    'firm and practice exchanged': { ...objectOfPractice, firm: practice, practice: firm },
    reference: { ...objectOfPractice, reference: utf8('INVENTED-KEY-0002') },
    'a shorter reference': { ...objectOfPractice, reference: reference.subarray(0, -1) },
    'a longer reference': { ...objectOfPractice, reference: Uint8Array.of(...reference, 0) },
    'other letters': { ...objectOfPractice, reference: utf8('invented-key-0001') },
  };
  for (const [part, other] of Object.entries(elsewhere)) {
    refusedAs('not_this_key', () => unwrap(keys, other, stored), part);
    // The other is a right one: what is wrapped as it opens as it, and not as this.
    const there = wrap(byPractice, other, key);
    assert.deepEqual(unwrap(keys, other, there), key, part);
    refusedAs('not_this_key', () => unwrap(keys, objectOfPractice, there), part);
  }
  assert.deepEqual(unwrap(keys, { ...objectOfPractice }, stored), key);
  assert.deepEqual(unwrap(keys, { ...objectOfPractice, firm: firm.toUpperCase() }, stored), key);

  // No firm is not the firm whose uuid is nought, nor is no practice such a practice.
  const nought = '00000000-0000-0000-0000-000000000000';
  const header = headerByHand('data', 'firm', 1);
  const none = sealedByHand(firmKey, header, { kind: 'data', reference }, key);
  const zeros = sealedByHand(firmKey, header, { ...dataKey, firm: nought }, key);
  refusedAs('not_this_key', () => unwrap(keys, { ...dataKey, firm: nought }, none));
  assert.deepEqual(unwrap(keys, { ...dataKey, firm: nought }, zeros), key);
  const practiceHeader = headerByHand('object', 'practice', 1);
  const noPractice = sealedByHand(byPractice.key as Uint8Array, practiceHeader, objectOfFirm, key);
  refusedAs('not_this_key', () =>
    unwrap(keys, { ...objectOfPractice, practice: nought }, noPractice),
  );
});

test('key wrap: a key is opened with the level and the version that it names [ADR-021]', () => {
  const asked: [Level, number][] = [];
  const noting: WrappingKeys = (level, version) => {
    asked.push([level, version]);
    return firmKey;
  };
  for (const version of [1, 255, 256, 258, 65_535]) {
    const stored = wrap({ ...byFirm, version }, dataKey, key);
    assert.deepEqual([...stored.subarray(3, 5)], [version >> 8, version & 0xff]);
    assert.deepEqual(unwrap(noting, dataKey, stored), key);
    assert.deepEqual(wrappedBy(stored), { kind: 'data', level: 'firm', version });
    assert.deepEqual(asked.pop(), ['firm', version]);
  }
  assert.deepEqual(asked, []);
  const wrong = [0, 65_536, 1.5, -1, NaN, Infinity, '1', 1n, null, undefined];
  for (const version of wrong as number[]) {
    refusedWith('version: not a whole number from 1 to 65535', () =>
      wrap({ ...byFirm, version }, dataKey, key),
    );
    refusedWith('version: not a whole number from 1 to 65535', () =>
      rewrap(unasked, dataKey, wrap(byFirm, dataKey, key), { ...byFirm, version }),
    );
  }

  const stored = wrap(byFirm, dataKey, key);
  refusedAs('no_key', () => unwrap(() => undefined, dataKey, stored));
  refusedAs('no_key', () => rewrap(() => undefined, dataKey, stored, byFirm));
  refusedAs('not_this_key', () => unwrap(() => counting(129), dataKey, stored));
  // Its own error is its own matter, and it is asked once.
  const failure = new Error('INVENTED failure');
  let count = 0;
  const failing: WrappingKeys = () => {
    count += 1;
    throw failure;
  };
  assert.equal(
    thrownBy(() => unwrap(failing, dataKey, stored)),
    failure,
  );
  assert.equal(
    thrownBy(() => rewrap(failing, dataKey, stored, byFirm)),
    failure,
  );
  assert.equal(count, 2);
});

test('key wrap: a key is wrapped again under a newer version, and says which one holds it [NFR-KEY-06]', () => {
  const newer: Wrapping = { level: 'firm', version: 2, key: counting(129) };
  const both: WrappingKeys = (level, version) => (version === 2 ? newer.key : keys(level, version));
  const old = wrap(byFirm, dataKey, key);
  const before = hex(old);
  const again = rewrap(keys, dataKey, old, newer);
  assert.deepEqual(wrappedBy(again), { kind: 'data', level: 'firm', version: 2 });
  assert.deepEqual(wrappedBy(old), { kind: 'data', level: 'firm', version: 1 });
  assert.equal(hex(old), before);
  assert.deepEqual(unwrap(both, dataKey, old), key);
  assert.deepEqual(unwrap(both, dataKey, again), key);
  // Once the old version is gone, the new form alone opens.
  const onlyNewer: WrappingKeys = (_, version) => (version === 2 ? newer.key : undefined);
  assert.deepEqual(unwrap(onlyNewer, dataKey, again), key);
  refusedAs('no_key', () => unwrap(onlyNewer, dataKey, old));
  // Nor is a missing one made up for by the first.
  refusedAs('no_key', () => unwrap(keys, dataKey, again));
  // The salt and the nonce are new ones, under the same version too.
  const same = rewrap(keys, dataKey, old, byFirm);
  assert.notEqual(hex(same.subarray(5, 21)), hex(old.subarray(5, 21)));
  assert.notEqual(hex(same.subarray(21, 33)), hex(old.subarray(21, 33)));
  assert.deepEqual(unwrap(keys, dataKey, same), key);

  // From the firm to the practice: the held part of an object that is released.
  const held = wrap(byFirm, objectOfFirm, key);
  const released = rewrap(keys, objectOfFirm, held, byPractice, objectOfPractice);
  assert.deepEqual(wrappedBy(released), { kind: 'object', level: 'practice', version: 1 });
  assert.deepEqual(unwrap(keys, objectOfPractice, released), key);
  refusedAs('not_this_key', () => unwrap(keys, objectOfFirm, released));
  // The same binding may be said a second time.
  const saidTwice = rewrap(keys, dataKey, old, newer, { ...dataKey });
  assert.deepEqual(unwrap(both, dataKey, saidTwice), key);

  // To what the table lacks, and to what is not the same key.
  refusedAs('not_allowed', () => rewrap(unasked, objectOfFirm, held, byPractice));
  refusedAs('not_allowed', () => rewrap(unasked, objectOfFirm, held, byFirm, objectOfPractice));
  refusedAs('not_allowed', () => rewrap(unasked, dataKey, old, { ...byFirm, level: 'root' }));
  const others: [About, Wrapping, About][] = [
    [dataKey, byFirm, { ...dataKey, kind: 'hash' }],
    [dataKey, byFirm, { ...dataKey, firm: uuid('0c') }],
    [dataKey, byFirm, { ...dataKey, reference: utf8('INVENTED-KEY-0002') }],
    [objectOfFirm, byPractice, { ...objectOfPractice, firm: uuid('0c') }],
    [objectOfFirm, byPractice, { ...objectOfPractice, reference: utf8('INVENTED-KEY-0002') }],
    [objectOfFirm, byFirm, { kind: 'practice', firm, practice, reference }],
    [objectOfPractice, byPractice, { ...objectOfPractice, practice: uuid('0c') }],
    [objectOfPractice, byFirm, objectOfFirm],
    [{ kind: 'object', reference }, byFirm, objectOfFirm],
    [{ kind: 'object', reference }, byPractice, objectOfPractice],
  ];
  for (const [about, wrapping, aboutNew] of others) {
    const { level } = everyAbout.find(
      (one) =>
        one.about.kind === about.kind &&
        one.about.firm === about.firm &&
        one.about.practice === about.practice,
    ) ?? { level: undefined };
    assert.ok(level);
    const stored = wrap({ level, version: 1, key: firmKey }, about, key);
    refusedAs('not_allowed', () => rewrap(unasked, about, stored, wrapping, aboutNew));
  }

  // One that does not open ends in the error that says so.
  refusedAs('not_this_key', () => rewrap(() => counting(1), dataKey, old, newer));
  refusedAs('not_this_key', () => rewrap(keys, dataKey, turned(old, 80), newer));
  refusedAs('not_this_key', () => rewrap(unasked, { ...dataKey, kind: 'hash' }, old, newer));
  refusedAs('malformed', () => rewrap(unasked, dataKey, old.subarray(1), newer));
});

test('key wrap: the same key is never stored as the same bytes [ADR-021]', () => {
  const [salts, nonces] = [new Set<string>(), new Set<string>()];
  let last = new Uint8Array();
  for (let count = 0; count < 10_000; count += 1) {
    last = Uint8Array.from(wrap(byFirm, dataKey, key));
    salts.add(hex(last.subarray(5, 21)));
    nonces.add(hex(last.subarray(21, 33)));
  }
  assert.deepEqual([salts.size, nonces.size], [10_000, 10_000]);
  // Wrapped again is wrapped anew.
  for (let count = 0; count < 1000; count += 1) {
    const again = rewrap(keys, dataKey, last, byFirm);
    salts.add(hex(again.subarray(5, 21)));
    nonces.add(hex(again.subarray(21, 33)));
  }
  assert.deepEqual([salts.size, nonces.size], [11_000, 11_000]);
  const [one, two] = [wrap(byFirm, dataKey, key), wrap(byFirm, dataKey, key)];
  assert.notEqual(hex(one), hex(two));
  for (const stored of [last, one, two]) assert.deepEqual(unwrap(keys, dataKey, stored), key);
});

test('key wrap: nothing that is no key is wrapped, used or given out [ADR-021]', () => {
  const stored = wrap(byFirm, dataKey, key);
  class Own extends Uint8Array {}
  const views = (bytes: Uint8Array): Uint8Array[] => [
    Uint8Array.from(bytes),
    Buffer.from(bytes),
    Buffer.from(Uint8Array.of(9, 9, 9, ...bytes, 9).buffer, 3, 32),
    Uint8Array.of(9, ...bytes, 9).subarray(1, 33),
    new Own(bytes),
  ];
  for (const given of views(key)) {
    assert.deepEqual(unwrap(keys, dataKey, wrap(byFirm, dataKey, given)), key);
  }
  for (const given of [...views(firmKey), createSecretKey(firmKey)]) {
    assert.deepEqual(unwrap(keys, dataKey, wrap({ ...byFirm, key: given }, dataKey, key)), key);
    assert.deepEqual(
      unwrap(() => given, dataKey, stored),
      key,
    );
  }
  // One byte that is not nought is enough, at either end.
  for (const at of [0, 31]) {
    const few = turned(new Uint8Array(32), at, 1);
    assert.deepEqual(unwrap(keys, dataKey, wrap(byFirm, dataKey, few)), few);
    const wrapping = { ...byFirm, key: few };
    assert.deepEqual(
      unwrap(() => createSecretKey(few), dataKey, wrap(wrapping, dataKey, key)),
      key,
    );
  }

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const ofSize = (object: KeyObject): KeyObject =>
    Object.defineProperty(object, 'symmetricKeySize', { value: 32 });
  const secretKey = createSecretKey(firmKey);
  class Lying extends Uint8Array {
    override some(): boolean {
      return true;
    }
  }
  const noKeyAtAll: unknown[] = [
    new Uint8Array(32),
    Buffer.alloc(32),
    new Lying(32),
    firmKey.subarray(1),
    Uint8Array.of(...firmKey, 0),
    new Uint8Array(),
    Object.defineProperty(Uint8Array.of(1, 2, 3), 'length', { value: 32 }),
    Object.defineProperty(Uint8Array.from(firmKey), 'length', { value: 31 }),
    Object.defineProperty(Uint8Array.from(firmKey), 'length', {
      get: () => assert.fail(hex(firmKey)),
    }),
    Uint16Array.from(firmKey),
    new Uint8ClampedArray(firmKey),
    new DataView(Uint8Array.from(firmKey).buffer),
    Uint8Array.from(firmKey).buffer,
    new Proxy(firmKey, {}),
    Object.create(Uint8Array.prototype),
    hex(firmKey),
    Array.from(firmKey),
    null,
    Promise.resolve(firmKey),
    // The platform ends the whole process when it is given some of these for a secret key.
    createSecretKey(new Uint8Array(32)),
    createSecretKey(firmKey.subarray(1)),
    ofSize(createSecretKey(firmKey.subarray(0, 16))),
    Object.create(KeyObject.prototype),
    ofSize(Object.create(KeyObject.prototype) as KeyObject),
    Object.create(Object.getPrototypeOf(secretKey) as object),
    Object.create(secretKey),
    new Proxy(secretKey, {}),
    privateKey,
    publicKey,
    ofSize(generateKeyPairSync('ed25519').privateKey),
    createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' })),
  ];
  for (const wrong of [...noKeyAtAll, undefined]) {
    const wrapping = { ...byFirm, key: wrong as Uint8Array };
    refusedWith('wrapping key: not a key of 32 bytes', () => wrap(wrapping, dataKey, key));
    refusedWith('wrapping key: not a key of 32 bytes', () =>
      rewrap(unasked, dataKey, stored, wrapping),
    );
    refusedWith('key: not 32 bytes of a key', () => wrap(byFirm, dataKey, wrong as Uint8Array));
  }
  for (const wrong of noKeyAtAll) {
    const given: WrappingKeys = () => wrong as Uint8Array;
    refusedWith('wrapping key: not a key of 32 bytes', () => unwrap(given, dataKey, stored));
    refusedWith('wrapping key: not a key of 32 bytes', () =>
      rewrap(given, dataKey, stored, byFirm),
    );
  }
  // A key object is a way to hold a key that wraps, not the bytes of one that is wrapped.
  refusedWith('key: not 32 bytes of a key', () =>
    wrap(byFirm, dataKey, secretKey as unknown as Uint8Array),
  );
  // What a key object says of itself is not what it is.
  const lying = Object.defineProperty(createSecretKey(new Uint8Array(32)), 'export', {
    value: () => Buffer.from(firmKey),
  });
  refusedWith('wrapping key: not a key of 32 bytes', () => unwrap(() => lying, dataKey, stored));

  // Noughts that someone else wrapped open, and are not given out.
  const noughts = sealedByHand(
    firmKey,
    headerByHand('data', 'firm', 1),
    dataKey,
    new Uint8Array(32),
  );
  refusedAs('malformed', () => unwrap(keys, dataKey, noughts));
  refusedAs('malformed', () => rewrap(keys, dataKey, noughts, byFirm));
});

test('key wrap: a key that calls itself a secret one is refused, and ends no process [ADR-021]', () => {
  // In a program of its own: the platform ends the whole process when it is given one.
  const program = `
    import { createSecretKey, generateKeyPairSync } from 'node:crypto';
    import { rewrap, unwrap, wrap } from './index.ts';
    import { counting, firm, reference } from './test-support/samples.ts';
    const about = { kind: 'data', firm, reference };
    const right = { level: 'firm', version: 1, key: counting(65) };
    const stored = wrap(right, about, counting(200));
    const secretKeys = Object.getPrototypeOf(createSecretKey(new Uint8Array(32)));
    const curve = generateKeyPairSync('ed25519');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    for (const other of [curve.privateKey, curve.publicKey, rsa.privateKey]) {
      const key = Object.setPrototypeOf(other, secretKeys);
      for (const act of [
        () => wrap({ ...right, key }, about, counting(200)),
        () => unwrap(() => key, about, stored),
        () => rewrap(() => right.key, about, stored, { ...right, key }),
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
    new Array<string>(9).fill('TypeError: wrapping key: not a key of 32 bytes'),
  );
});

test('key wrap: no two results share their memory [ADR-021]', () => {
  const other = counting(150);
  const [one, two] = [wrap(byFirm, dataKey, key), wrap(byFirm, dataKey, other)];
  const apart = (act: (stored: Uint8Array) => Uint8Array): void => {
    const first = act(one);
    const before = hex(first);
    const second = act(two);
    // The first is still what it was when the second was made, and when that is changed.
    assert.equal(hex(first), before);
    assert.notEqual(first.buffer, second.buffer);
    second.fill(0);
    assert.equal(hex(first), before);
  };
  const first = unwrap(keys, dataKey, one);
  assert.deepEqual(unwrap(keys, dataKey, two), other);
  assert.deepEqual(first, key);
  apart((stored) => unwrap(keys, dataKey, stored));
  apart((stored) => rewrap(keys, dataKey, stored, byFirm));
  apart((stored) => wrap(byFirm, dataKey, stored === one ? key : other));
});

interface Made {
  bytes: Uint8Array;
  /** What it was made from by the package, or the function of the platform that gave it. */
  from?: unknown;
  by?: string;
}

/** Every array of bytes that the package makes or is given by the platform while this runs. */
function madeBy(act: () => unknown): { made: Made[]; end: unknown } {
  const made: Made[] = [];
  const decipher = createDecipheriv('aes-256-gcm', counting(1), counting(1).subarray(0, 12));
  const secretKeys = Object.getPrototypeOf(createSecretKey(counting(1))) as object;
  // What the platform gives: the pieces of an opened key, and the bytes of a key object.
  const restored = (
    [
      [Object.getPrototypeOf(decipher), 'update'],
      [secretKeys, 'export'],
    ] as [object, string][]
  ).map(([place, name]) => {
    const before = Object.getOwnPropertyDescriptor(place, name) ?? assert.fail(name);
    Object.defineProperty(place, name, {
      ...before,
      value(...given: unknown[]): unknown {
        const bytes = Reflect.apply(before.value as () => unknown, this, given) as Uint8Array;
        made.push({ bytes, by: name });
        return bytes;
      },
    });
    return () => Object.defineProperty(place, name, before);
  });
  const { Uint8Array: own } = globalThis;
  globalThis.Uint8Array = new Proxy(own, {
    construct(target, given: unknown[]) {
      const bytes = Reflect.construct(target, given) as Uint8Array;
      made.push({ bytes, from: given[0] });
      return bytes;
    },
  });
  try {
    return { end: act(), made };
  } catch (error) {
    return { end: error, made };
  } finally {
    globalThis.Uint8Array = own;
    for (const restore of restored) restore();
  }
}

test('key wrap: of its own copies of a key none is left, however a call ends [NFR-KEY-09]', () => {
  const inside = Uint8Array.from(randomBytes(32));
  const above = Uint8Array.from(randomBytes(32));
  const next = Uint8Array.from(randomBytes(32));
  const short = Uint8Array.from(randomBytes(31));
  const by: Wrapping = { level: 'firm', version: 1, key: above };
  const newer: Wrapping = { level: 'firm', version: 2, key: next };
  const objects = {
    by: { ...by, key: createSecretKey(above) },
    newer: { ...newer, key: createSecretKey(next) },
    short: { ...by, key: createSecretKey(short) },
  };
  const wrongAbout = { ...dataKey, firm: 'INVENTED' };
  const lying = Object.defineProperty(Uint8Array.from(inside), 'length', { value: 31 });
  const [salt, nonce] = [randomBytes(16), randomBytes(12)];
  const stored = wrapWith(by, dataKey, inside, salt, nonce);
  const badTag = turned(stored, 80);
  const noughts = sealedByHand(above, headerByHand('data', 'firm', 1), dataKey, new Uint8Array(32));
  const none = new Uint8Array();
  const noText = Symbol('no bytes') as unknown as Uint8Array;
  const get: WrappingKeys = () => above;
  const failure = new Error('INVENTED failure');
  const failing: WrappingKeys = () => {
    throw failure;
  };
  const again = (
    keysOf = get,
    bytes = stored,
    wrapping = newer,
    aboutNew = dataKey,
    newSalt: Uint8Array = salt,
    newNonce: Uint8Array = nonce,
  ): Uint8Array => rewrapWith(keysOf, dataKey, bytes, wrapping, aboutNew, newSalt, newNonce);

  const calls: [what: string, end: string, act: () => unknown][] = [
    ['wrap', 'ok', () => wrapWith(by, dataKey, inside, salt, nonce)],
    ['wrap by an object', 'ok', () => wrapWith(objects.by, dataKey, inside, salt, nonce)],
    ['wrap, another level', 'not_allowed', () => wrap({ ...by, level: 'root' }, dataKey, inside)],
    ['wrap, no such about', 'TypeError', () => wrap(by, wrongAbout, inside)],
    ['wrap, a short key', 'TypeError', () => wrap(by, dataKey, short)],
    ['wrap, a key of another length', 'TypeError', () => wrap(by, dataKey, lying)],
    ['wrap, by a short key', 'TypeError', () => wrap({ ...by, key: short }, dataKey, inside)],
    ['wrap, by a short object', 'TypeError', () => wrap(objects.short, dataKey, inside)],
    ['wrap, no salt', 'TypeError', () => wrapWith(by, dataKey, inside, noText, nonce)],
    ['wrap, no nonce', 'TypeError', () => wrapWith(by, dataKey, inside, salt, none)],

    ['unwrap', 'ok', () => unwrap(get, dataKey, stored)],
    ['unwrap by an object', 'ok', () => unwrap(() => objects.by.key, dataKey, stored)],
    ['unwrap, no key', 'no_key', () => unwrap(() => undefined, dataKey, stored)],
    ['unwrap, no key to be had', 'Error', () => unwrap(failing, dataKey, stored)],
    ['unwrap, another key', 'not_this_key', () => unwrap(() => next, dataKey, stored)],
    ['unwrap, a changed tag', 'not_this_key', () => unwrap(get, dataKey, badTag)],
    ['unwrap, noughts', 'malformed', () => unwrap(get, dataKey, noughts)],
    ['unwrap by a short key', 'TypeError', () => unwrap(() => short, dataKey, stored)],
    [
      'unwrap by a short object',
      'TypeError',
      () => unwrap(() => objects.short.key, dataKey, stored),
    ],

    ['rewrap', 'ok', () => again()],
    ['rewrap by objects', 'ok', () => again(() => objects.by.key, stored, objects.newer)],
    ['rewrap, another level', 'not_allowed', () => again(get, stored, { ...newer, level: 'root' })],
    ['rewrap as another', 'not_allowed', () => again(get, stored, newer, objectOfFirm)],
    ['rewrap, no such about', 'TypeError', () => again(get, stored, newer, wrongAbout)],
    ['rewrap, no key', 'no_key', () => again(() => undefined)],
    ['rewrap, no key to be had', 'Error', () => again(failing)],
    ['rewrap, a changed tag', 'not_this_key', () => again(get, badTag)],
    ['rewrap, noughts', 'malformed', () => again(get, noughts)],
    ['rewrap, other bytes', 'malformed', () => again(get, stored.subarray(1))],
    ['rewrap by a short key', 'TypeError', () => again(get, stored, { ...newer, key: short })],
    ['rewrap, no salt', 'TypeError', () => again(get, stored, newer, dataKey, noText)],
    ['rewrap, no nonce', 'TypeError', () => again(get, stored, newer, dataKey, salt, none)],
  ];

  const saltOfNoughts = noughts.subarray(5, 21);
  const secrets: Record<string, Uint8Array> = { inside, above, next, short };
  for (const [name, one] of Object.entries({ above, next })) {
    for (const [at, given] of [salt, saltOfNoughts].entries()) {
      secrets[`sub-key ${String(at)} of ${name}`] = new Uint8Array(
        hkdfSync('sha256', one, given, 'rcm key wrap 1', 32),
      );
    }
  }
  const before = Object.values(secrets).map(hex);
  for (const [what, expected, act] of calls) {
    const { made, end } = madeBy(act);
    const said =
      end instanceof KeyWrapError ? end.reason : end instanceof Error ? end.constructor.name : 'ok';
    assert.equal(said, expected, what);
    if (said === 'ok') {
      assert.ok(
        made.some(({ bytes }) => bytes === end),
        `${what}: what it makes is watched`,
      );
    }
    for (const { bytes, from, by: giver } of made) {
      if (bytes === end) continue;
      const left = Buffer.from(bytes.buffer);
      for (const [name, secret] of Object.entries(secrets)) {
        for (let at = 0; at + 8 <= secret.length; at += 1) {
          assert.ok(
            !left.includes(Buffer.from(secret.subarray(at, at + 8))),
            `${what}: ${name} is left`,
          );
        }
      }
      // The platform gives memory back with what it opened still in it, one such piece in each.
      if (giver === 'update') assert.ok(bytes.length <= 8, `${what}: opened in too large a piece`);
      // From a number or from other bytes it could be one that the runtime copies by itself.
      if (giver === undefined && (bytes.length === 32 || bytes.length === 31)) {
        assert.ok(from instanceof ArrayBuffer, `${what}: bytes in the heap of the runtime`);
      }
    }
  }
  // What the caller gave is the caller's to overwrite.
  assert.deepEqual(Object.values(secrets).map(hex), before);
});

test('key wrap: an error tells nothing of a key, the stored bytes or the reference [ADR-021]', () => {
  const stored = wrap(byFirm, dataKey, key);
  const named = utf8('INVENTED-SECRET-NAME');
  const long = Uint8Array.from({ length: 201 }, (_, at) => named[at % named.length] ?? 0);
  const secret = Buffer.from(named).toString();
  const shortKey = key.subarray(1);
  const noughts = sealedByHand(
    firmKey,
    headerByHand('data', 'firm', 1),
    dataKey,
    new Uint8Array(32),
  );
  const about = { ...dataKey, reference: named };
  const other = secret as unknown;
  const errors = [
    () => unwrap(() => undefined, dataKey, stored),
    () => unwrap(() => counting(1), dataKey, stored),
    () => unwrap(keys, about, stored),
    () => unwrap(keys, { ...dataKey, kind: 'hash' }, stored),
    () => unwrap(keys, dataKey, turned(stored, 40)),
    () => unwrap(keys, dataKey, stored.subarray(1)),
    () => unwrap(keys, dataKey, turned(stored, 0)),
    () => unwrap(keys, dataKey, noughts),
    () => unwrap(keys, { kind: 'data', reference: named }, stored),
    () => unwrap(() => shortKey, dataKey, stored),
    () => unwrap(() => createSecretKey(shortKey), dataKey, stored),
    () => unwrap(keys, dataKey, other as Uint8Array),
    () => wrappedBy(stored.subarray(1)),
    () => wrappedBy(other as Uint8Array),
    () => wrap(byPractice, about, key),
    () => wrap(byFirm, about, shortKey),
    () => wrap(byFirm, about, other as Uint8Array),
    () => wrap(byFirm, { ...about, reference: long }, key),
    () => wrap({ ...byFirm, key: shortKey }, about, key),
    () => wrap({ ...byFirm, version: other as number }, about, key),
    () => wrap({ ...byFirm, level: other as Level }, about, key),
    () => wrap({ ...byFirm, [secret]: 1 }, about, key),
    () => wrap(other as Wrapping, about, key),
    ...['kind', 'firm', 'practice', 'reference', secret].map(
      (part) => () => wrap(byFirm, { ...about, [part]: secret }, key),
    ),
    () => rewrap(keys, dataKey, stored, byFirm, about),
    () => rewrap(keys, dataKey, turned(stored, 40), byFirm),
    () => rewrap(keys, dataKey, stored, { ...byFirm, key: shortKey }),
  ].map((act) => thrownBy(act));
  const reasons = new Set(errors.map((error) => (error as { reason?: string }).reason));
  assert.deepEqual(
    reasons,
    new Set(['no_key', 'not_this_key', 'malformed', 'not_allowed', undefined]),
  );
  // Any eight bytes together are too many, in the ways in which bytes are written.
  const never = [key, firmKey, counting(1), stored, noughts, named].flatMap((bytes) => {
    const pieces: string[] = [];
    for (let at = 0; at + 8 <= bytes.length; at += 1) {
      const piece = bytes.subarray(at, at + 8);
      // Eight noughts, or the like, are not written down as a secret.
      if (new Set(piece).size < 4) continue;
      pieces.push(hex(piece), Array.from(piece).join(','), Array.from(piece).join(', '));
      pieces.push(Buffer.from(piece).toString('base64').slice(0, 10));
    }
    return pieces;
  });
  for (const error of errors) {
    assert.ok(error instanceof Error);
    assert.equal(error.cause, undefined);
    const own = Reflect.ownKeys(error).map((name) => String(Reflect.get(error, name)));
    const shown = [...own, String(error), inspect(error, { showHidden: true, depth: null })];
    for (const text of shown) {
      for (const one of [...never, secret]) assert.equal(text.includes(one), false);
    }
    const fields = Reflect.ownKeys(error).filter((name) => name !== 'stack');
    assert.deepEqual(
      fields.sort(),
      'reason' in error ? ['message', 'name', 'reason'] : ['message'],
    );
  }
});

test('key wrap: bytes of another form are no wrapped key [ADR-021]', () => {
  const stored = wrap(byFirm, dataKey, key);
  const wrong: Record<string, unknown> = {
    'no bytes': new Uint8Array(),
    'a header alone': stored.subarray(0, 5),
    '80 bytes': stored.subarray(0, 80),
    '82 bytes': Uint8Array.of(...stored, 0),
    'version 0': Uint8Array.from(stored).fill(0, 3, 5),
    'other numbers': Uint16Array.from(stored),
    'a forged length': Object.defineProperty(Uint8Array.of(...stored, 0), 'length', { value: 81 }),
    'a length that throws': Object.defineProperty(Uint8Array.from(stored), 'length', {
      get: () => assert.fail(hex(stored)),
    }),
    'a proxy': new Proxy(stored, {}),
    'a list': Array.from(stored),
    'a text': hex(stored),
    nothing: null,
  };
  for (const [what, bytes] of Object.entries(wrong)) {
    refusedAs('malformed', () => unwrap(unasked, dataKey, bytes as Uint8Array), what);
    refusedAs('malformed', () => wrappedBy(bytes as Uint8Array), what);
    refusedAs('malformed', () => rewrap(unasked, dataKey, bytes as Uint8Array, byFirm), what);
  }
  // A view into other bytes is read where it lies, as a database driver gives it.
  const around = Uint8Array.of(7, 7, 7, ...stored, 7, 7);
  assert.deepEqual(unwrap(keys, dataKey, around.subarray(3, 84)), key);
  assert.deepEqual(unwrap(keys, dataKey, Buffer.from(around.buffer, 3, 81)), key);
  assert.deepEqual(wrappedBy(Buffer.from(around.buffer, 3, 81)), wrappedBy(stored));
});

test('key wrap: what is said of a key in a wrong form is refused [ADR-021]', () => {
  const stored = wrap(byFirm, dataKey, key);
  const names = 'about reference: not 1 to 200 bytes';
  const wrong: [string, unknown][] = [
    ['about firm: not a uuid', { ...dataKey, firm: 'INVENTED' }],
    ['about firm: not a uuid', { ...dataKey, firm: `${firm}0` }],
    ['about firm: not a uuid', { ...dataKey, firm: ` ${firm}` }],
    ['about firm: not a uuid', { ...dataKey, firm: firm.replaceAll('-', '') }],
    ['about firm: not a uuid', { ...dataKey, firm: [firm] }],
    // A caller that means to name a firm and has none is not one that names none.
    ['about firm: not a uuid', { ...dataKey, firm: undefined }],
    ['about practice: not a uuid', { ...dataKey, practice: undefined }],
    ['about practice: not a uuid', { ...dataKey, practice: null }],
    ['about practice: not a uuid', { ...dataKey, practice: '' }],
    [names, { ...dataKey, reference: new Uint8Array() }],
    [names, { ...dataKey, reference: new Uint8Array(201) }],
    [names, { ...dataKey, reference: 'INVENTED' }],
    [names, { ...dataKey, reference: Uint16Array.of(1) }],
    [names, { kind: 'data', firm }],
    ['about: something that is no part of one', { ...dataKey, practise: practice }],
    ['about: something that is no part of one', { ...dataKey, [Symbol('firm')]: firm }],
    [
      'about: something that is no part of one',
      Object.defineProperty({ ...dataKey }, 'practice', { value: practice }),
    ],
    [
      'about: something that is no part of one',
      Object.defineProperty({ ...dataKey }, 'firm', { enumerable: true, get: () => firm }),
    ],
    ['about: not a plain object', null],
    ['about: not a plain object', 'INVENTED'],
    ['about: not a plain object', new Map(Object.entries(dataKey))],
    ['about: not a plain object', Object.create(dataKey)],
    ['about: not a plain object', new Proxy(dataKey, {})],
  ];
  for (const [message, given] of wrong) {
    refusedWith(message, () => wrap(byFirm, given as About, key));
    refusedWith(message, () => unwrap(unasked, given as About, stored));
    refusedWith(message, () => rewrap(unasked, given as About, stored, byFirm));
    refusedWith(message, () => rewrap(unasked, dataKey, stored, byFirm, given as About));
  }
  const noWrappings: unknown[] = [null, new Proxy(byFirm, {}), Object.create(byFirm)];
  for (const given of noWrappings) {
    refusedWith('wrapping: not a plain object', () => wrap(given as Wrapping, dataKey, key));
  }
  refusedWith('wrapping: something that is no part of one', () =>
    wrap({ ...byFirm, firm } as Wrapping, dataKey, key),
  );
  for (const right of [
    { ...dataKey, reference: Uint8Array.of(0) },
    { ...dataKey, reference: new Uint8Array(200) },
    { ...dataKey, reference: Buffer.from('INVENTED') },
    Object.setPrototypeOf({ ...dataKey }, null) as About,
  ]) {
    assert.deepEqual(unwrap(keys, right, wrap(byFirm, right, key)), key);
  }

  // What every object inherits is no part of what is said, nor makes up for what is missing.
  const everyObject = Object.prototype as { practice?: string; firm?: string };
  try {
    everyObject.practice = practice;
    everyObject.firm = firm;
    assert.deepEqual(unwrap(keys, dataKey, stored), key);
    refusedAs('not_allowed', () => wrap(byFirm, { kind: 'data', reference }, key));
  } finally {
    delete everyObject.practice;
    delete everyObject.firm;
  }
});

test('key wrap: what was given can change later, and what was given back too [ADR-021]', () => {
  const given = Uint8Array.from(key);
  const wrappingKey = Uint8Array.from(firmKey);
  const name = Uint8Array.from(reference);
  const about: About = { ...dataKey, reference: name };
  const stored = wrap({ ...byFirm, key: wrappingKey }, about, given);
  // Nothing that was given is changed.
  assert.deepEqual([given, wrappingKey, name], [key, firmKey, reference]);
  const before = hex(stored);
  given.fill(0);
  wrappingKey.fill(0);
  name.fill(0);
  assert.equal(hex(stored), before);
  const opened = unwrap(keys, dataKey, stored);
  assert.deepEqual(opened, key);
  assert.equal(hex(stored), before);

  // Each result has bytes of its own: a view of shared ones would show those beside it.
  for (const result of [stored, opened, rewrap(keys, dataKey, stored, byFirm)]) {
    assert.equal(Object.getPrototypeOf(result), Uint8Array.prototype);
    assert.equal(result.buffer.byteLength, result.length);
  }
  opened.fill(0);
  assert.deepEqual(unwrap(keys, dataKey, stored), key);

  // Changed by the very function that gives the key, after all of it was read.
  const held = wrap(byFirm, objectOfFirm, key);
  const changing = (after: () => void): WrappingKeys => {
    const mine = Uint8Array.from(firmKey);
    return () => {
      after();
      return mine;
    };
  };
  const old: About = { ...objectOfFirm, reference: Uint8Array.from(reference) };
  const aboutNew: About = { ...objectOfPractice, reference: Uint8Array.from(reference) };
  const wrapping: Wrapping = { ...byPractice, key: counting(97) };
  const read = Uint8Array.from(held);
  const released = rewrap(
    changing(() => {
      read.fill(0);
      old.reference.fill(0);
      aboutNew.reference.fill(0);
      aboutNew.practice = uuid('0c');
      (wrapping.key as Uint8Array).fill(0);
      wrapping.version = 9;
    }),
    old,
    read,
    wrapping,
    aboutNew,
  );
  assert.deepEqual(wrappedBy(released), { kind: 'object', level: 'practice', version: 1 });
  assert.deepEqual(unwrap(keys, objectOfPractice, released), key);
  // The key that a function gives stays as it is.
  const mine = Uint8Array.from(firmKey);
  unwrap(() => mine, objectOfFirm, held);
  assert.deepEqual(mine, firmKey);
});

test('key wrap: the vectors hold in both implementations [ADR-021]', () => {
  // The other is in another language and outside this repository; what it computed is the file.
  const held = vectors.map(({ about, wrapping }) => {
    const parts = `${'firm' in about ? 'a' : 'no'} firm, ${'practice' in about ? 'a' : 'no'} practice`;
    return [`${about.kind}, ${parts}`, wrapping.level];
  });
  assert.deepEqual(Object.fromEntries(held), table);
  assert.equal(vectors.length, 16);
  for (const { name, wrapping, about, key: inside, salt, nonce, stored, ...vector } of vectors) {
    const { level, version } = wrapping;
    const wrappingKey = keys(level, version);
    assert.ok(wrappingKey instanceof Uint8Array, name);
    assert.deepEqual(unwrap(keys, about, stored), inside, name);
    assert.deepEqual(wrappedBy(stored), { kind: about.kind, level, version }, name);
    const written = wrapWith({ ...wrapping, key: wrappingKey }, about, inside, salt, nonce);
    assert.equal(hex(written), hex(stored), name);
    const header = headerByHand(about.kind, level, version);
    assert.equal(hex(boundByHand(header, about)), vector.associatedData, name);
    assert.equal(vector.info, 'rcm key wrap 1', name);
    const byHand = sealedByHand(wrappingKey, header, about, inside, salt, nonce);
    assert.equal(hex(byHand), hex(stored), name);
  }
  assert.equal(rewraps.length, 2);
  for (const { from, to } of rewraps) {
    const [old, made] = [from, to].map((name) => vectors.find((one) => one.name === name));
    assert.ok(old && made);
    const wrappingKey = keys(made.wrapping.level, made.wrapping.version);
    assert.ok(wrappingKey);
    const written = rewrapWith(
      keys,
      old.about,
      old.stored,
      { ...made.wrapping, key: wrappingKey },
      made.about,
      made.salt,
      made.nonce,
    );
    assert.equal(hex(written), hex(made.stored), `${from} to ${to}`);
  }
});
