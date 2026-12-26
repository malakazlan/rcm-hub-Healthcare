import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { sealInput } from './batch.ts';
import {
  digestOf,
  eventHash,
  headerOf,
  readHeader,
  sealOf,
  signHeader,
  verifyHeader,
  type AuditEvent,
  type Batch,
  type EventRecord,
} from './index.ts';
import { batchVectors, eventVectors, firstOf, hex } from './test-support/vectors.ts';

const firm = '0193a000-0000-7000-8000-00000000000a';
const otherFirm = '0193a000-0000-7000-8000-00000000000b';
/** The numbers 1 to 32: the chain key of the vectors, and no key of the product. */
const chainKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const filled = (byte: number, length = 32): Uint8Array => new Uint8Array(length).fill(byte);
const batch = (given: Partial<Batch> = {}): Batch => ({
  scope: { firm },
  first: 7n,
  last: 8n,
  count: 2,
  hashes: [filled(0xa1), filled(0xb2)],
  previousSeal: filled(0xc3),
  ...given,
});

test('seal: a batch is sealed over its scope, its numbers, its hashes and the seal before [FR-P3-042]', () => {
  // Written by hand from the format.
  const scope = '01 0193a00000007000800000000000000a';
  const numbers = '0000000000000007 0000000000000008 00000002';
  const [a, b, c, d] = ['a1', 'b2', 'c3', 'd4'].map((byte) => byte.repeat(32));
  const joined = (...parts: (string | undefined)[]): string => parts.join('').replaceAll(' ', '');
  assert.equal(hex(sealInput(batch())), joined('01', scope, numbers, a, b, c));
  const seal = sealOf(chainKey, batch());
  assert.equal(
    hex(seal),
    createHmac('sha256', chainKey)
      .update(Buffer.from(joined('01', scope, numbers, a, b, c), 'hex'))
      .digest('hex'),
  );
  // The digest is over the same bytes, without the key.
  const digest = (...parts: (string | undefined)[]): string =>
    createHash('sha256')
      .update(Buffer.from(joined(...parts), 'hex'))
      .digest('hex');
  const digested = digest('01', scope, numbers, a, b, c);
  assert.equal(hex(digestOf(batch())), digested);
  assert.equal(
    hex(headerOf(batch(), 258, filled(0xd4))),
    joined('01', scope, numbers, '00000102', c, digested, d),
  );
  // A digest that the caller puts beside the batch is not taken.
  const withDigest = { ...batch(), digest: filled(0xe5) };
  assert.deepEqual(headerOf(withDigest, 1, seal), headerOf(batch(), 1, seal));
  // The platform has a scope of one byte. The first batch follows 32 bytes of nought.
  const first = batch({ scope: 'platform', previousSeal: null });
  assert.equal(hex(sealInput(first)), joined('01', '02', numbers, a, b, '00'.repeat(32)));
  assert.deepEqual(
    sealInput(batch({ scope: 'platform', previousSeal: filled(0) })),
    sealInput(first),
  );
  assert.equal(
    hex(headerOf(first, 1, filled(0xd4))),
    joined(
      '01',
      '02',
      numbers,
      '00000001',
      '00'.repeat(32),
      digest('01', '02', numbers, a, b, '00'.repeat(32)),
      d,
    ),
  );

  // The vectors: each seal, and the second batch follows the first.
  for (const {
    name,
    batch: given,
    keyVersion,
    bytes,
    digest: open,
    seal: sealed,
    header,
  } of batchVectors) {
    assert.equal(hex(sealInput(given)), bytes, name);
    assert.equal(hex(digestOf(given)), open, name);
    assert.equal(hex(sealOf(chainKey, given)), sealed, name);
    assert.equal(hex(headerOf(given, keyVersion, sealOf(chainKey, given))), header, name);
  }
  const [one, two, platform] = batchVectors;
  assert.ok(one && two && platform);
  assert.equal(one.batch.previousSeal, null);
  assert.equal(two.batch.previousSeal && hex(two.batch.previousSeal), one.seal);
  assert.equal(two.batch.first, one.batch.last + 1n);
  assert.equal(platform.batch.scope, 'platform');
  assert.deepEqual(
    one.batch.hashes.map(hex),
    eventVectors.slice(0, 3).map(({ hash }) => hash),
  );

  // A change to any part is another seal, and so is another key.
  const changes: Batch[] = [
    batch({ scope: { firm: otherFirm } }),
    batch({ scope: 'platform' }),
    batch({ first: 8n, last: 9n }),
    batch({ hashes: [filled(0xb2), filled(0xa1)] }),
    batch({ hashes: [filled(0xa1), filled(0xb3)] }),
    batch({ last: 7n, count: 1, hashes: [filled(0xa1)] }),
    batch({ previousSeal: null }),
    batch({ previousSeal: filled(0xc4) }),
  ];
  const seals = [batch(), ...changes].map((given) => hex(sealOf(chainKey, given)));
  seals.push(hex(sealOf(filled(1), batch())));
  assert.equal(new Set(seals).size, changes.length + 2);
});

test('seal: a batch whose numbers do not fit is refused [FR-P3-042]', () => {
  const [a, b] = [filled(0xa1), filled(0xb2)];
  const refused = (given: Record<string, unknown>, message: RegExp): void => {
    const wrong = batch(given);
    assert.throws(() => sealOf(chainKey, wrong), message);
    assert.throws(() => headerOf(wrong, 1, filled(0xd4)), message);
    assert.throws(() => digestOf(wrong), message);
  };
  refused({ count: 0, hashes: [], first: 8n, last: 7n }, /count/);
  refused({ count: 0, hashes: [] }, /count/);
  refused({ count: 1 }, /count/);
  refused({ count: 3 }, /count/);
  refused({ hashes: [a] }, /count/);
  refused({ hashes: [a, b, a] }, /count/);
  refused({ count: 2n }, /count/);
  refused({ last: 9n }, /sequence numbers/);
  refused({ last: 7n }, /sequence numbers/);
  refused({ first: 8n, last: 7n }, /sequence numbers/);
  refused({ first: 7, last: 8 }, /sequence numbers/);
  refused({ first: -1n, last: 0n }, /sequence numbers/);
  refused({ first: 2n ** 63n - 1n, last: 2n ** 63n }, /sequence numbers/);
  assert.ok(sealOf(chainKey, batch({ first: 2n ** 63n - 2n, last: 2n ** 63n - 1n })));
  assert.ok(sealOf(chainKey, batch({ first: 0n, last: 1n })));
  for (const wrong of [filled(1, 31), filled(1, 33), filled(1, 0), 'a1'.repeat(16)]) {
    refused({ hashes: [a, wrong] }, /hash: not 32 bytes/);
    refused({ previousSeal: wrong }, /previous seal: not 32 bytes/);
  }
  refused({ previousSeal: undefined }, /previous seal: not 32 bytes/);
  refused({ scope: { firm: 'x' } }, /scope: not a uuid/);
  refused({ scope: {} }, /scope: not a uuid/);
  refused({ scope: 'firm' }, /scope: not a uuid/);

  for (const length of [0, 31, 33]) {
    assert.throws(() => sealOf(filled(1, length), batch()), /chain key: not 32 bytes/);
    assert.throws(() => headerOf(batch(), 1, filled(1, length)), /^TypeError: seal: not 32 bytes/);
  }
  for (const version of [-1, 1.5, 2_147_483_648, NaN]) {
    assert.throws(() => headerOf(batch(), version, filled(0xd4)), /key version/);
  }
});

test('seal: a header is read back as its fields, and one of a wrong form is refused [ADR-005]', () => {
  for (const scope of [{ firm }, 'platform'] as const) {
    const given = batch({ scope, first: 2n ** 40n, last: 2n ** 40n + 1n });
    assert.deepEqual(readHeader(headerOf(given, 258, filled(0xd4))), {
      scope,
      first: 2n ** 40n,
      last: 2n ** 40n + 1n,
      count: 2,
      keyVersion: 258,
      previousSeal: filled(0xc3),
      digest: Uint8Array.from(digestOf(given)),
      seal: filled(0xd4),
    });
  }
  // What is read is a copy: the header can change afterwards.
  const header = headerOf(batch({ previousSeal: null }), 1, filled(0xd4));
  const read = readHeader(header);
  header.fill(0xee);
  assert.deepEqual([read.previousSeal, read.seal], [filled(0), filled(0xd4)]);

  const good = Uint8Array.from(headerOf(batch(), 1, filled(0xd4)));
  assert.equal(good.length, 138);
  for (const wrong of [
    new Uint8Array(),
    good.subarray(1),
    good.subarray(0, 137),
    Uint8Array.of(...good, 0),
    good.with(0, 2), // another version
    good.with(1, 2), // the platform, and the length of a firm
    good.with(1, 3), // no such scope
  ]) {
    assert.throws(() => readHeader(wrong), /^TypeError: header: not a header of this version$/);
  }
  // Byte 25 is the last of the first number, 33 of the last number, 37 of the count, and
  // 18 and 38 the highest of the first number and of the key version.
  for (const wrong of [
    good.with(25, 6),
    good.with(33, 9),
    good.with(37, 3),
    good.with(25, 9).with(37, 0),
    good.with(18, 0x80).with(26, 0x80),
    good.with(38, 0x80),
  ]) {
    assert.throws(() => readHeader(wrong), /^TypeError: header: numbers that do not fit$/);
  }
});

test('seal: a changed event is found with the public key alone [ADR-005]', () => {
  // In the service: the chain key and the signing key, and what goes into the copy.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  interface Copy {
    scope: Batch['scope'];
    first: bigint;
    events: readonly { event: AuditEvent; records: readonly EventRecord[] }[];
    previousSeal: Uint8Array | null;
  }
  const events = eventVectors.slice(0, 3).map(({ event, records }) => ({ event, records }));
  const [one, two, three] = events;
  assert.ok(one && two && three);
  const copy: Copy = { scope: { firm }, first: 7n, events, previousSeal: filled(0xc3) };
  const batchOf = ({ scope, first, events: held, previousSeal }: Copy): Batch => ({
    scope,
    first,
    last: first + BigInt(held.length) - 1n,
    count: held.length,
    hashes: held.map(({ event, records }) => eventHash(event, records)),
    previousSeal,
  });
  const sealed = batchOf(copy);
  const header = headerOf(sealed, 1, sealOf(chainKey, sealed));
  const signature = signHeader(privateKey, header);

  // Outside: the public key, the header, its signature and the events. No chain key.
  const holds = (given: Copy): boolean =>
    verifyHeader(publicKey, header, signature) &&
    hex(digestOf(batchOf(given))) === hex(readHeader(header).digest);
  assert.equal(holds(copy), true);

  const altered = { ...one, event: { ...one.event, outcome: 'refused' } };
  const [record, ...others] = one.records;
  assert.ok(record);
  const alteredRecord = { ...one, records: [{ ...record, record_type: 'role' }, ...others] };
  for (const [what, changed] of Object.entries<Partial<Copy>>({
    'a field changed': { events: [altered, two, three] },
    'a field of a record changed': { events: [alteredRecord, two, three] },
    'two events in each other’s place': { events: [two, one, three] },
    'the first left out': { events: [two, three] },
    'the first left out, the numbers moved': { events: [two, three], first: 8n },
    'the last left out': { events: [one, two] },
    'one more': { events: [one, two, three, three] },
    'another seal before': { previousSeal: filled(0xc4) },
    'no seal before': { previousSeal: null },
    'another firm': { scope: { firm: otherFirm } },
    'the platform': { scope: 'platform' },
    'other numbers': { first: 8n },
  })) {
    assert.equal(holds({ ...copy, ...changed }), false, what);
  }
  // Nor does a header made anew for the changed events help: its signature is missing.
  const forged = batchOf({ ...copy, events: [altered, two, three] });
  assert.equal(verifyHeader(publicKey, headerOf(forged, 1, filled(0xd4)), signature), false);
});

test('seal: a signed header is verified with the public key alone [ADR-005]', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Uint8Array.from(
    Buffer.from(publicKey.export({ format: 'jwk' }).x ?? '', 'base64url'),
  );
  assert.equal(raw.length, 32);
  const { batch: given, keyVersion } = firstOf(batchVectors);
  const header = headerOf(given, keyVersion, sealOf(chainKey, given));
  const signature = signHeader(privateKey, header);
  assert.equal(signature.length, 64);
  assert.equal(verifyHeader(raw, header, signature), true);
  assert.equal(verifyHeader(publicKey, header, signature), true);
  const ofPlatform = headerOf(batch({ scope: 'platform' }), 1, filled(0xd4));
  assert.equal(verifyHeader(raw, ofPlatform, signHeader(privateKey, ofPlatform)), true);

  // Any byte of the header or of the signature that changes.
  const turned = (bytes: Uint8Array, index: number): Uint8Array =>
    bytes.with(index, (bytes[index] ?? 0) ^ 1);
  for (const index of header.keys()) {
    assert.equal(verifyHeader(raw, turned(header, index), signature), false, String(index));
  }
  for (const index of signature.keys()) {
    assert.equal(verifyHeader(raw, header, turned(signature, index)), false, String(index));
  }
  // The header of another batch, of another key version, and another person's key.
  const second = headerOf(given, keyVersion + 1, sealOf(chainKey, given));
  assert.equal(verifyHeader(raw, second, signature), false);
  assert.equal(verifyHeader(raw, ofPlatform, signature), false);
  const stranger = generateKeyPairSync('ed25519');
  assert.equal(verifyHeader(stranger.publicKey, header, signature), false);

  // Of a wrong length or form: an answer, never an error.
  const cut = [new Uint8Array(), signature.subarray(1), Uint8Array.of(...signature, 0)];
  for (const wrong of cut) assert.equal(verifyHeader(raw, header, wrong), false);
  for (const wrong of [new Uint8Array(), raw.subarray(1), Uint8Array.of(...raw, 0)]) {
    assert.equal(verifyHeader(wrong, header, signature), false);
  }
  for (const wrong of [new Uint8Array(), header.subarray(1), Uint8Array.of(...header, 0)]) {
    assert.equal(verifyHeader(raw, wrong, signature), false);
  }
  const untyped = verifyHeader as (...given: unknown[]) => boolean;
  assert.equal(untyped(undefined, header, signature), false);
  assert.equal(untyped(raw, null, signature), false);
  assert.equal(untyped(raw, header, 'signature'), false);
  assert.equal(untyped(privateKey, header, signature), false);

  // The signing key signs a header of this version and nothing else, and no other kind of
  // key signs one.
  const later = header.with(0, 2);
  for (const wrong of [later, header.subarray(1), Uint8Array.of(...header, 0), header.with(1, 2)]) {
    assert.throws(() => signHeader(privateKey, wrong), /not a header/);
    assert.equal(verifyHeader(raw, wrong, sign(null, wrong, privateKey)), false);
  }
  // Bytes, and not something else that holds the same numbers.
  const alike: unknown[] = [
    Uint16Array.from(header),
    Array.from(header),
    new DataView(new ArrayBuffer(138)),
  ];
  for (const wrong of alike as Uint8Array[]) {
    assert.throws(() => signHeader(privateKey, wrong), /not a header/);
    assert.throws(() => readHeader(wrong), /not a header/);
    assert.equal(verifyHeader(raw, wrong, signature), false);
  }
  const wide = Uint16Array.from(header);
  assert.equal(untyped(raw, wide, sign(null, wide, privateKey)), false);
  assert.equal(verifyHeader(raw, Buffer.from(header), signature), true);
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.throws(() => signHeader(other.privateKey, header), /not a private key of Ed25519/);
  assert.throws(() => signHeader(publicKey, header), /not a private key of Ed25519/);
  assert.equal(verifyHeader(other.publicKey, header, sign(null, header, other.privateKey)), false);
});
