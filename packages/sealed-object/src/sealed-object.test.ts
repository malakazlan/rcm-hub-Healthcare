import assert from 'node:assert/strict';
import crypto, {
  createHash,
  createSecretKey,
  generateKeyPairSync,
  type KeyObject,
} from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { test, type TestContext } from 'node:test';
import * as index from './index.ts';
import {
  longestObject,
  seal,
  SealedObjectError,
  segmentSize,
  unseal,
  type Binding,
  type SealedObjectReason,
} from './index.ts';
import { sealWith } from './sealed-object.ts';
import {
  clearBytes,
  gathered,
  hex,
  sourceOf,
  unhex,
  vectorKey,
  vectorPrefix,
  vectors,
} from './test-support/vectors.ts';

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const binding: Binding = { firm: uuid('0a'), practice: uuid('a1'), objectToken: uuid('01') };
const ofFirm: Binding = { ...binding, practice: null };
const [headerLength, tagLength] = [12, 16];
const sealedSegment = segmentSize + tagLength;

/** What was given out before the error, and the error, which has to be of the package. */
async function refused(
  reason: SealedObjectReason,
  make: () => AsyncIterable<Uint8Array>,
  what?: string,
): Promise<number> {
  let length = 0;
  try {
    for await (const part of make()) length += part.length;
  } catch (error) {
    assert.ok(error instanceof SealedObjectError, `${what ?? ''}: ${String(error)}`);
    assert.equal(error.reason, reason, what);
    assert.equal(error.cause, undefined);
    assert.deepEqual(Object.keys(error).sort(), ['name', 'reason']);
    return length;
  }
  return assert.fail(`${what ?? ''}: nothing was refused as ${reason}`);
}
/** The opening of these bytes, under the key they were sealed with. */
const opening =
  (sealed: Uint8Array, bound: Binding = binding) =>
  () =>
    unseal(vectorKey(), bound, sourceOf(sealed));

test('sealed object: each vector is sealed and opened as the format says [ADR-021, SR-P4-024]', async () => {
  assert.equal(segmentSize, 1_048_576);
  assert.equal(longestObject, 209_715_200);
  assert.equal(vectors.length, 4);
  for (const vector of vectors) {
    const clear = clearBytes(vector.clearLength);
    const sealed = await gathered(
      sealWith(vectorKey(), vector.binding, sourceOf(clear), vectorPrefix),
    );
    assert.equal(sealed.length, vector.sealedLength, vector.name);
    assert.equal(createHash('sha256').update(sealed).digest('hex'), vector.sealedSha256);
    if (vector.sealed !== undefined) assert.equal(hex(sealed), vector.sealed);
    assert.equal(hex(sealed.subarray(0, headerLength)), vector.header);
    vector.segments.forEach(({ tag }, number) => {
      const end = Math.min(headerLength + (number + 1) * sealedSegment, sealed.length);
      assert.equal(hex(sealed.subarray(end - tagLength, end)), tag, vector.name);
    });
    assert.deepEqual(
      await gathered(unseal(vectorKey(), vector.binding, sourceOf(sealed))),
      clear,
      vector.name,
    );
  }
  // The format, part by part, by hand: what no change of the code may move.
  assert.equal(vectors[0]?.header, '01' + '00100000' + '01020304050607');
  assert.deepEqual(vectors[1]?.segments[0], {
    nonce: '01020304050607' + '00000000' + '01',
    additionalData: [
      '01', // the format
      '0193a00000007000800000000000000a', // the firm
      '0193a000000040008000000000000002', // the object
      '0193a0000000700080000000000000a1', // the practice
      '00000000' + '01', // the first segment, and the last
    ].join(''),
    tag: '2002eb80f15f5b3f30470bf52d0616e4',
  });
  assert.equal(vectors[0]?.segments[0]?.additionalData.slice(66, 98), '0'.repeat(32));
});

// Written from the format with the platform's other interface: a mistake in the one is not
// in the other.
test('sealed object: each vector opens with a second computation [ADR-021]', async () => {
  const { subtle } = globalThis.crypto;
  for (const vector of vectors) {
    const sealed = await gathered(
      seal(vectorKey(), vector.binding, sourceOf(clearBytes(vector.clearLength))),
    );
    const prefix = hex(sealed.subarray(5, headerLength));
    const key = await subtle.importKey('raw', vectorKey(), 'AES-GCM', false, ['decrypt']);
    const parts: Uint8Array[] = [];
    for (const [number, { nonce, additionalData }] of vector.segments.entries()) {
      const at = headerLength + number * sealedSegment;
      const opened = await subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: new Uint8Array(unhex(prefix + nonce.slice(14))),
          additionalData: new Uint8Array(unhex(additionalData)),
          tagLength: 128,
        },
        key,
        new Uint8Array(sealed.subarray(at, at + sealedSegment)),
      );
      parts.push(new Uint8Array(opened));
    }
    assert.deepEqual(new Uint8Array(Buffer.concat(parts)), clearBytes(vector.clearLength));
  }
});

test('sealed object: what is sealed is opened again, whatever the chunks [FR-P4-020]', async () => {
  for (const [length, segments] of [
    [0, 1],
    [1, 1],
    [segmentSize - 1, 1],
    [segmentSize, 1],
    [segmentSize + 1, 2],
    [3 * segmentSize, 3],
    [3 * segmentSize + 5, 4],
  ] as const) {
    const clear = clearBytes(length);
    for (const size of [length < 2 ? 1 : 1000, 3 * 1024 * 1024]) {
      const written = await gathered(seal(vectorKey(), binding, sourceOf(clear, size)));
      assert.equal(written.length, 12 + 16 * segments + length);
      const read = await gathered(unseal(vectorKey(), binding, sourceOf(written, size)));
      assert.deepEqual(read, clear, `${String(length)} in ${String(size)}`);
    }
  }
  // Byte by byte over the border of a segment. Once: a million chunks take seconds.
  const over = clearBytes(segmentSize + 1);
  const byByte = await gathered(sealWith(vectorKey(), binding, sourceOf(over, 1), vectorPrefix));
  const whole = await gathered(sealWith(vectorKey(), binding, sourceOf(over), vectorPrefix));
  assert.deepEqual(byByte, whole);
  // The header, then each segment whole.
  const lengths: number[] = [];
  for await (const part of seal(vectorKey(), ofFirm, sourceOf(clearBytes(segmentSize + 1), 7))) {
    lengths.push(part.length);
  }
  assert.deepEqual(lengths, [12, sealedSegment, 17]);
  // An empty chunk is nothing, also after a full segment.
  const spaced = (async function* () {
    yield await Promise.resolve(new Uint8Array());
    yield clearBytes(segmentSize);
    yield new Uint8Array();
  })();
  assert.equal((await gathered(seal(vectorKey(), ofFirm, spaced))).length, 12 + sealedSegment);
});

test('sealed object: the same bytes are never sealed the same way [SR-P4-024]', async () => {
  const prefixes = new Set<string>();
  for (let n = 0; n < 200; n += 1) {
    const sealed = await gathered(seal(vectorKey(), binding, sourceOf(clearBytes(3))));
    prefixes.add(hex(sealed.subarray(5, 12)));
  }
  assert.equal(prefixes.size, 200);
});

test('sealed object: a changed, moved, missing or added segment is refused [FR-P4-081]', async () => {
  const clear = clearBytes(2 * segmentSize + 10);
  const sealed = await gathered(seal(vectorKey(), binding, sourceOf(clear)));
  const border = (number: number): number => headerLength + number * sealedSegment;
  const flipped = (at: number): Uint8Array =>
    Uint8Array.from(sealed, (byte, place) => (place === at ? byte ^ 1 : byte));
  const joined = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));
  const [header, first, second, last] = [
    sealed.subarray(0, headerLength),
    sealed.subarray(border(0), border(1)),
    sealed.subarray(border(1), border(2)),
    sealed.subarray(border(2)),
  ];
  // Each with how many clear bytes may be given out before the refusal: whole segments alone.
  const cases: [string, Uint8Array, number][] = [
    ['a byte of the first segment', flipped(border(0)), 0],
    ['a byte of the second segment', flipped(border(1) + 500), segmentSize],
    ['a byte of the last segment', flipped(border(2) + 9), 2 * segmentSize],
    ['a byte of the first tag', flipped(border(1) - 1), 0],
    ['a byte of the last tag', flipped(sealed.length - 1), 2 * segmentSize],
    ['a byte of the prefix', flipped(5), 0],
    ['the last byte of the prefix', flipped(11), 0],
    ['two segments exchanged', joined(header, second, first, last), 0],
    ['a segment repeated', joined(header, first, first, last), segmentSize],
    ['the last segment removed', joined(header, first, second), segmentSize],
    ['a middle segment removed', joined(header, first, last), segmentSize],
    ['the last segment twice', joined(sealed, last), 2 * segmentSize],
    ['a segment after the last', joined(sealed, first), 2 * segmentSize],
    ['one byte after the last', joined(sealed, Uint8Array.of(0)), 2 * segmentSize],
    ['cut inside the last tag', sealed.subarray(0, -1), 2 * segmentSize],
    ['cut inside the second segment', sealed.subarray(0, border(1) + 1000), segmentSize],
    ['cut inside a tag', sealed.subarray(0, border(1) + 5), segmentSize],
    ['cut after the first segment', sealed.subarray(0, border(1)), 0],
    ['the header alone', header, 0],
  ];
  for (const [what, changed, before] of cases) {
    assert.equal(await refused('integrity', opening(changed), what), before, what);
  }
  assert.deepEqual(await gathered(opening(sealed)()), clear);
});

test('sealed object: it opens as the object of its firm, practice and token alone [SR-P4-046]', async () => {
  const clear = clearBytes(20);
  const sealed = await gathered(seal(vectorKey(), binding, sourceOf(clear)));
  const others: Record<string, Binding> = {
    firm: { ...binding, firm: uuid('0b') },
    token: { ...binding, objectToken: uuid('02') },
    practice: { ...binding, practice: uuid('a2') },
    'no practice': ofFirm,
    'firm and token exchanged': { ...binding, firm: uuid('01'), objectToken: uuid('0a') },
  };
  for (const [what, other] of Object.entries(others)) {
    assert.equal(await refused('integrity', opening(sealed, other), what), 0);
    const there = await gathered(seal(vectorKey(), other, sourceOf(clear)));
    assert.deepEqual(await gathered(opening(there, other)()), clear, what);
    assert.equal(await refused('integrity', opening(there), what), 0);
  }
  const anotherKey = () => unseal(new Uint8Array(32).fill(9), binding, sourceOf(sealed));
  assert.equal(await refused('integrity', anotherKey), 0);
  // A uuid is its 16 bytes, however it is written.
  const upper = { ...binding, firm: binding.firm.toUpperCase() };
  assert.deepEqual(await gathered(opening(sealed, upper)()), clear);
});

test('sealed object: a header of another format is refused before any segment [ADR-021]', async () => {
  const sealed = await gathered(seal(vectorKey(), binding, sourceOf(clearBytes(5))));
  const starting = (start: string): Uint8Array =>
    Uint8Array.from([...unhex(start), ...sealed.subarray(start.length / 2)]);
  for (const [what, changed] of Object.entries({
    'format 2': starting('02'),
    'format 0': starting('00'),
    'half the segment size': starting('0100080000'),
    'one more than the segment size': starting('0100100001'),
    '11 bytes': sealed.subarray(0, 11),
    nothing: new Uint8Array(),
  })) {
    assert.equal(await refused('bad_format', opening(changed), what), 0);
  }
});

/** A source that says how many of its bytes were asked for. */
function measured(total: number, size: number): { read: () => number; source: typeof source } {
  let given = 0;
  async function* source(): AsyncGenerator<Uint8Array> {
    const chunk = new Uint8Array(size);
    while (given < total) {
      const next = chunk.subarray(0, Math.min(size, total - given));
      given += next.length;
      yield await Promise.resolve(next);
    }
  }
  return { read: () => given, source };
}

test('sealed object: 200 MB are sealed, and no byte is read after the one too many [FR-P4-020]', async () => {
  const most = 209_715_200;
  const right = measured(most, segmentSize);
  let length = 0;
  for await (const part of seal(vectorKey(), binding, right.source())) length += part.length;
  assert.equal(length, 12 + 16 * 200 + most);

  // One byte too many, and more behind it that nobody asks for.
  const { read, source } = measured(most + 1000, segmentSize + 1);
  await refused('too_large', () => seal(vectorKey(), binding, source()));
  assert.ok(read() > most && read() <= most + segmentSize + 1);
  const byByte = (async function* () {
    yield* measured(most, segmentSize).source();
    yield Uint8Array.of(1);
    assert.fail('it was read further');
  })();
  await refused('too_large', () => seal(vectorKey(), binding, byByte));
});

test('sealed object: a wrong key or binding is refused before the source is read [SR-P4-024]', async () => {
  const unread = (): AsyncIterable<Uint8Array> => ({
    [Symbol.asyncIterator]: () => assert.fail('the source was read'),
  });
  const { privateKey } = generateKeyPairSync('ed25519');
  const keys: Record<string, unknown> = {
    '31 bytes': new Uint8Array(31).fill(7),
    '33 bytes': new Uint8Array(33).fill(7),
    'no bytes': new Uint8Array(),
    text: 'a'.repeat(32),
    nothing: undefined,
    'a key of 16 bytes': createSecretKey(new Uint8Array(16).fill(7)),
    'a private key': privateKey,
    'a proxy of a key': new Proxy(createSecretKey(vectorKey()), {}),
  };
  for (const act of [seal, unseal]) {
    for (const [what, key] of Object.entries(keys)) {
      await refused('bad_key', () => act(key as Uint8Array, binding, unread()), what);
    }
    for (const [what, wrong] of Object.entries({
      firm: { ...binding, firm: '' },
      'no token': { ...binding, objectToken: undefined },
      token: { ...binding, objectToken: `${uuid('01')}0` },
      practice: { ...binding, practice: 'a1' },
      'no practice said': { firm: binding.firm, objectToken: binding.objectToken },
    })) {
      await refused('bad_binding', () => act(vectorKey(), wrong as Binding, unread()), what);
    }
  }
});

/** The keys that reach the platform's cipher, as they are when it is called. */
function noting(t: TestContext): { seen: (Uint8Array | KeyObject)[]; stop: () => void } {
  const seen: (Uint8Array | KeyObject)[] = [];
  for (const name of ['createCipheriv', 'createDecipheriv'] as const) {
    const real = crypto[name] as (...given: unknown[]) => unknown;
    t.mock.method(crypto, name, (...given: unknown[]) => {
      const key = given[1] as Uint8Array | KeyObject;
      if (key instanceof Uint8Array) assert.deepEqual(new Uint8Array(key), vectorKey());
      seen.push(key);
      return real(...given);
    });
  }
  syncBuiltinESMExports();
  return {
    seen,
    stop: () => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    },
  };
}

test('sealed object: the copies of the key are zero after the call, and the key given is untouched [NFR-KEY-09]', async (t) => {
  const { seen, stop } = noting(t);
  /** The copy of one call, which is one array for all its segments, and is wiped now. */
  const wiped = (what: string, calls: number): void => {
    assert.equal(seen.length, calls, what);
    const [copy] = seen;
    assert.ok(copy instanceof Uint8Array && seen.every((one) => one === copy), what);
    assert.notEqual(copy, given);
    assert.deepEqual(new Uint8Array(copy), new Uint8Array(32), what);
    assert.deepEqual(given, vectorKey(), what);
    seen.length = 0;
  };
  const given = vectorKey();
  const clear = clearBytes(segmentSize + 1);
  try {
    const sealed = await gathered(sealWith(given, binding, sourceOf(clear), vectorPrefix));
    wiped('sealed', 2);
    await gathered(unseal(given, binding, sourceOf(sealed)));
    wiped('opened', 2);
    await refused('integrity', () => unseal(given, ofFirm, sourceOf(sealed)));
    wiped('refused', 1);
    // A source that fails, and a reader that has enough.
    const failing = (async function* () {
      yield await Promise.resolve(clear);
      throw new Error('the source ended');
    })();
    await assert.rejects(gathered(seal(given, binding, failing)), { message: 'the source ended' });
    wiped('failed', 1);
    for await (const part of unseal(given, binding, sourceOf(sealed))) {
      assert.equal(part.length, segmentSize);
      break;
    }
    wiped('left', 1);

    // The key is taken at the call: what its owner does with the array after is no matter.
    const early = vectorKey();
    const later = unseal(early, binding, sourceOf(sealed));
    early.fill(0);
    assert.deepEqual(await gathered(later), clear);
    seen.length = 0;

    // A key object is used as it is.
    const object = createSecretKey(vectorKey());
    const same = await gathered(sealWith(object, binding, sourceOf(clear), vectorPrefix));
    assert.deepEqual(same, sealed);
    assert.deepEqual(await gathered(unseal(object, binding, sourceOf(sealed))), clear);
    assert.ok(seen.length === 4 && seen.every((one) => one === object));
  } finally {
    stop();
  }
});

test('sealed object: the package gives out no way to choose a prefix [ADR-021]', () => {
  assert.deepEqual(Object.keys(index).sort(), [
    'SealedObjectError',
    'longestObject',
    'seal',
    'segmentSize',
    'unseal',
  ]);
  assert.deepEqual([index.seal.length, index.unseal.length], [3, 3]);
});
