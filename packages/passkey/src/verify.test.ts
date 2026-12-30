import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  cbor,
  softwareAuthenticator,
  type Algorithm,
  type Authenticator,
  type Cbor,
  type EnrolmentStatement,
  type SignInAnswer,
  type Statement,
} from '@rcm/passkey-test';
import { newChallenge, verifiedEnrolment, verifiedSignIn, type Credential } from './index.ts';

const origin = 'https://firm.example.test';
const relyingParty = { id: 'firm.example.test', name: 'The hub' };

const ceremony = (challenge: string) => ({ challenge, origin, relyingParty: relyingParty.id });

/** An enrolment in which the authenticator states what `changes` says. */
async function enrol(device: Authenticator, changes: Partial<EnrolmentStatement> = {}) {
  const challenge = newChallenge();
  const answer = device.enrol(ceremony(challenge), changes);
  return verifiedEnrolment({ answer, challenge, origin, relyingParty });
}

async function enrolled(device: Authenticator): Promise<Credential> {
  const result = await enrol(device);
  assert.ok(result.ok, JSON.stringify(result));
  return result.credential;
}

/** A sign-in in which the authenticator states what `changes` says. */
function signIn(device: Authenticator, credential: Credential, changes: Partial<Statement> = {}) {
  const challenge = newChallenge();
  const answer = device.signIn(ceremony(challenge), changes);
  return verifiedSignIn({ answer, challenge, origin, relyingParty, credential });
}

const algorithms: Algorithm[] = ['ES256', 'EdDSA', 'RS256'];

test('passkey: an enrolment gives what the authenticator stated [FR-P1-010, FR-P1-124]', async () => {
  for (const algorithm of algorithms) {
    const device = softwareAuthenticator({ algorithm, counter: 7 });
    assert.deepEqual(await enrol(device), {
      ok: true,
      credential: {
        id: device.id,
        publicKey: new Uint8Array(device.keys.publicKey),
        counter: 7,
        transports: ['usb'],
        syncable: false,
        synced: false,
        model: device.model,
      },
    });
  }
  // A key that attests with itself, which a browser passes on although none was asked for.
  const attesting = softwareAuthenticator();
  assert.equal((await enrol(attesting, { format: 'packed' })).ok, true);
  assert.deepEqual(
    await enrol(attesting, { format: 'packed', signer: softwareAuthenticator().keys }),
    { ok: false, why: 'signature' },
  );
});

test('passkey: a sign-in gives the new counter [FR-P1-010, SR-P1-019]', async () => {
  for (const algorithm of algorithms) {
    const device = softwareAuthenticator({ algorithm, counter: 7 });
    const credential = await enrolled(device);
    assert.deepEqual(await signIn(device, credential), { ok: true, counter: 8, synced: false });
    const kept = { ...credential, publicKey: Buffer.from(credential.publicKey), counter: 8 };
    assert.deepEqual(await signIn(device, kept), { ok: true, counter: 9, synced: false });
  }
});

test('passkey: a synced passkey is accepted, and its counter of 0 twice [FR-P1-124]', async () => {
  const device = softwareAuthenticator({ synced: true });
  const credential = await enrolled(device);
  assert.equal(credential.syncable, true);
  assert.equal(credential.synced, true);
  assert.equal(credential.counter, 0);
  for (const time of ['first', 'second']) {
    assert.deepEqual(
      await signIn(device, credential),
      { ok: true, counter: 0, synced: true },
      time,
    );
  }
  // It can be synced and is not yet; afterwards the sign-in says that it is.
  const later = softwareAuthenticator({ synced: true });
  const early = await enrol(later, { backupState: false });
  assert.ok(early.ok);
  assert.equal(early.credential.syncable, true);
  assert.equal(early.credential.synced, false);
  assert.deepEqual(await signIn(later, early.credential), { ok: true, counter: 0, synced: true });
  // One that cannot be synced and says it is contradicts itself.
  const wrong = { backupEligible: false, backupState: true };
  assert.deepEqual(await enrol(later, wrong), { ok: false, why: 'form' });
  assert.deepEqual(await signIn(later, early.credential, wrong), { ok: false, why: 'form' });
});

/** What an authenticator or a browser may state that is false in both ceremonies. */
const falseStatements: [changes: Partial<Statement>, why: string][] = [
  [{ origin: 'http://firm.example.test' }, 'origin'],
  [{ origin: 'https://other.example.test' }, 'origin'],
  [{ origin: 'https://example.test' }, 'origin'],
  [{ origin: 'https://firm.example.test:8443' }, 'origin'],
  [{ origin: 'https://firm.example.test.attacker.test' }, 'origin'],
  // The same place in another writing is another origin: a browser writes it in one way only.
  [{ origin: 'https://firm.example.test/' }, 'origin'],
  [{ origin: 'https://FIRM.example.test' }, 'origin'],
  [{ origin: 'https://firm.example.test:443' }, 'origin'],
  [{ clientData: { crossOrigin: true } }, 'origin'],
  [{ clientData: { crossOrigin: 'false' } }, 'origin'],
  [{ clientData: { crossOrigin: 1 } }, 'origin'],
  [{ clientData: { crossOrigin: true, topOrigin: 'https://attacker.test' } }, 'origin'],
  [{ clientData: { crossOrigin: true, topOrigin: origin } }, 'origin'],
  [{ clientData: { crossOrigin: false, topOrigin: 'https://attacker.test' } }, 'origin'],
  [{ clientData: { topOrigin: '' } }, 'origin'],
  [{ relyingParty: 'example.test' }, 'relying_party'],
  [{ relyingParty: 'portal.example.test' }, 'relying_party'],
  [{ relyingParty: 'FIRM.example.test' }, 'relying_party'],
  [{ userVerified: false }, 'user_verification'],
  [{ userPresent: false }, 'user_verification'],
  [{ userPresent: false, userVerified: false }, 'user_verification'],
  [{ challenge: newChallenge() }, 'challenge'],
  [{ challenge: '' }, 'challenge'],
  [{ type: 'payment.get' }, 'challenge'],
  [{ clientData: { origin: undefined } }, 'form'],
  [{ clientData: { origin: [origin] } }, 'form'],
];

test('passkey: an enrolment for another place, person or moment is refused [SR-P1-019, FR-P1-010]', async () => {
  const device = softwareAuthenticator();
  await enrolled(device);
  for (const [changes, why] of falseStatements) {
    assert.deepEqual(await enrol(device, changes), { ok: false, why }, JSON.stringify(changes));
  }
  const ofASignIn = { type: 'webauthn.get' };
  assert.deepEqual(await enrol(device, ofASignIn), { ok: false, why: 'challenge' });
});

test('passkey: a sign-in for another place, person or moment is refused [SR-P1-019, FR-P1-010]', async () => {
  const device = softwareAuthenticator();
  const credential = await enrolled(device);
  assert.equal((await signIn(device, credential)).ok, true);
  for (const [changes, why] of falseStatements) {
    assert.deepEqual(
      await signIn(device, credential, changes),
      { ok: false, why },
      JSON.stringify(changes),
    );
  }
  const ofAnEnrolment = { type: 'webauthn.create' };
  assert.deepEqual(await signIn(device, credential, ofAnEnrolment), {
    ok: false,
    why: 'challenge',
  });
});

test('passkey: a place that the caller states wrongly accepts nobody [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const credential = await enrolled(device);
  const challenge = newChallenge();
  const wrongly: [object, string][] = [
    [{ origin: 'https://firm.example.test/' }, 'origin'],
    [{ origin: 'https://FIRM.example.test' }, 'origin'],
    [{ origin: 'https://firm.example.test:443' }, 'origin'],
    [{ origin: '' }, 'origin'],
    [{ origin: undefined }, 'origin'],
    [{ origin: [origin] }, 'origin'],
    [{ relyingParty: { id: 'FIRM.example.test', name: '' } }, 'relying_party'],
    [{ relyingParty: { id: '', name: '' } }, 'relying_party'],
    [{ relyingParty: { id: undefined, name: '' } }, 'relying_party'],
    [{ relyingParty: { id: [relyingParty.id], name: '' } }, 'relying_party'],
    [{ challenge: undefined }, 'challenge'],
    [{ challenge: '' }, 'challenge'],
  ];
  // The answer is right for the first round, and in the second it repeats what was stated.
  for (const repeats of [false, true]) {
    for (const [stated, why] of wrongly) {
      const ask = { challenge, origin, relyingParty, ...stated };
      const changes = repeats
        ? { clientData: { challenge: ask.challenge, origin: ask.origin } }
        : {};
      const place = ceremony(challenge);
      const enrolment = await verifiedEnrolment({ ...ask, answer: device.enrol(place, changes) });
      const answer = device.signIn(place, changes);
      const signedIn = await verifiedSignIn({ ...ask, answer, credential });
      for (const result of [enrolment, signedIn]) {
        assert.equal(result.ok, false, JSON.stringify(stated));
        if (!repeats) assert.deepEqual(result, { ok: false, why }, JSON.stringify(stated));
      }
    }
  }
});

test('passkey: a host of its own, a port and an address work when all state them [SR-P1-019]', async () => {
  for (const [at, host] of [
    ['http://localhost:5173', 'localhost'],
    ['https://firm.example.test:8443', 'firm.example.test'],
    ['https://[2001:db8::1]', '[2001:db8::1]'],
  ] as const) {
    const device = softwareAuthenticator();
    const challenge = newChallenge();
    const answer = device.enrol({ challenge, origin: at, relyingParty: host });
    const place = { origin: at, relyingParty: { id: host, name: 'The hub' } };
    assert.equal((await verifiedEnrolment({ answer, challenge, ...place })).ok, true, at);
  }
});

test('passkey: a signature of other keys, or for another credential, is refused [SR-P1-019]', async () => {
  for (const algorithm of algorithms) {
    const device = softwareAuthenticator({ algorithm });
    const other = softwareAuthenticator({ algorithm });
    const credential = await enrolled(device);
    const refused = { ok: false, why: 'signature' };
    assert.deepEqual(await signIn(device, credential, { signer: other.keys }), refused);
    assert.deepEqual(await signIn(other, credential), refused);
    // The right keys, and an answer that names the credential of another person.
    const challenge = newChallenge();
    const answer = { ...device.signIn(ceremony(challenge)), id: other.id, rawId: other.id };
    assert.deepEqual(
      await verifiedSignIn({ answer, challenge, origin, relyingParty, credential }),
      refused,
    );
  }
});

test('passkey: a counter must rise, unless both are 0 [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const credential = await enrolled(device);
  const at = (kept: number, counter: number) =>
    signIn(device, { ...credential, counter: kept }, { counter });
  for (const [kept, stated] of [
    [0, 1],
    [5, 6],
    [5, 4_294_967_295],
  ] as const) {
    assert.deepEqual(await at(kept, stated), { ok: true, counter: stated, synced: false });
  }
  for (const [kept, stated] of [
    [5, 5],
    [5, 4],
    [5, 0],
    [1, 0],
  ] as const) {
    const shown = `${String(kept)}, then ${String(stated)}`;
    assert.deepEqual(await at(kept, stated), { ok: false, why: 'counter' }, shown);
  }
  // Only the holder of the key can raise the alarm of a copied passkey.
  const forged = { counter: 1, signer: softwareAuthenticator().keys };
  assert.deepEqual(await signIn(device, { ...credential, counter: 5 }, forged), {
    ok: false,
    why: 'signature',
  });
});

test('passkey: a credential that the caller kept wrongly is the fault of the caller [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const credential = await enrolled(device);
  const wrongly: [name: string, value: unknown][] = [
    ...[null, undefined, '1', 1n, -1, 1.5, Number.NaN, 2 ** 53].map((value): [string, unknown] => [
      'counter',
      value,
    ]),
    ...[null, undefined, 1, 'false'].map((value): [string, unknown] => ['syncable', value]),
    ...[
      null,
      1e10,
      [1, 2],
      'AQIDBA',
      Buffer.of(0xff),
      cbor([1, 2]),
      softwareAuthenticator({ algorithm: 'ES384' }).keys.publicKey,
    ].map((value): [string, unknown] => ['publicKey', value]),
  ];
  for (const [name, value] of wrongly) {
    await assert.rejects(
      signIn(device, { ...credential, [name]: value }),
      { name: 'TypeError', message: 'not a stored credential' },
      `${name}: ${String(value)}`,
    );
  }
});

test('passkey: a passkey that can be synced only since its enrolment, or no longer, is refused [FR-P1-124]', async () => {
  const refused = { ok: false, why: 'backup' };
  const bound = softwareAuthenticator();
  const boundCredential = await enrolled(bound);
  for (const backupState of [false, true]) {
    const changes = { backupEligible: true, backupState };
    assert.deepEqual(await signIn(bound, boundCredential, changes), refused);
  }
  const synced = softwareAuthenticator({ synced: true });
  const changes = { backupEligible: false, backupState: false };
  assert.deepEqual(await signIn(synced, await enrolled(synced), changes), refused);
  // Only the holder of the key can say so, as with the counter.
  const forged = { backupEligible: true, signer: softwareAuthenticator().keys };
  assert.deepEqual(await signIn(bound, boundCredential, forged), { ok: false, why: 'signature' });
});

test('passkey: a key of an algorithm that was not offered is refused [SR-P1-019]', async () => {
  const refused = { ok: false, why: 'algorithm' };
  assert.deepEqual(await enrol(softwareAuthenticator({ algorithm: 'ES384' })), refused);

  // A key that is not what its algorithm says could be enrolled and never used.
  const device = softwareAuthenticator();
  const { publicKey } = device.keys;
  // Byte 4 follows the map (a5), the kind (01 02) and the label of the algorithm (03).
  const offered = [0x26, 0x27].map((algorithm) => {
    const changed = Buffer.from(publicKey);
    changed.writeUInt8(algorithm, 4);
    return changed;
  });
  assert.deepEqual(offered[0], publicKey);
  assert.deepEqual(await enrol(device, { publicKey: offered[1] ?? publicKey }), refused);
  // The last byte of the second coordinate: the point is no longer on the curve.
  const offCurve = Buffer.from(publicKey);
  offCurve.writeUInt8(offCurve.readUInt8(offCurve.length - 1) ^ 1, offCurve.length - 1);
  assert.deepEqual(await enrol(device, { publicKey: offCurve }), refused);
  // The curve of ES384 (02) under the name of ES256.
  const { publicKey: wide } = softwareAuthenticator({ algorithm: 'ES384' }).keys;
  // -35 takes two bytes (38 22) where -7 takes one (26).
  const misnamed = Buffer.concat([wide.subarray(0, 4), Buffer.of(0x26), wide.subarray(6)]);
  assert.deepEqual(await enrol(device, { publicKey: misnamed }), refused);
  // An RSA key that signs with SHA-1 (-65535, or 39 fffe) in place of SHA-256 (-257, or 39 0100).
  const ofRsa = softwareAuthenticator({ algorithm: 'RS256' });
  const old = Buffer.from(ofRsa.keys.publicKey);
  old.writeUInt16BE(0xfffe, 5);
  assert.deepEqual(await enrol(ofRsa, { publicKey: old }), refused);
});

/** The two coordinates of a key of ES256, which stand after their labels at fixed places. */
const coordinates = (key: Buffer): [x: Buffer, y: Buffer] => [
  key.subarray(10, 42),
  key.subarray(45, 77),
];

test('passkey: a key holds what its kind asks for and nothing more [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const [x, y] = coordinates(device.keys.publicKey);
  const good: [number, Cbor][] = [
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, x],
    [-3, y],
  ];
  const withChange = (...changes: [number, Cbor][]) => cbor(new Map([...good, ...changes]));
  const keyOnly = (publicKey: Uint8Array) => enrol(device, { publicKey });
  assert.equal((await keyOnly(cbor(new Map(good)))).ok, true);

  const zero = Buffer.of(0);
  const wrong: [string, Uint8Array][] = [
    ['the kind of RSA', withChange([1, 3])],
    ['the kind of Ed25519', withChange([1, 1])],
    ['the curve of ES384', withChange([-1, 2])],
    ['a private part', withChange([-4, Buffer.alloc(32, 1)])],
    ['a label of 1 KB', withChange([100, Buffer.alloc(1024)])],
    ['a key id', withChange([2, Buffer.of(1)])],
    ['x of 33 bytes', withChange([-2, Buffer.concat([zero, x])])],
    ['x of 31 bytes', withChange([-2, x.subarray(1)])],
    ['y of 33 bytes', withChange([-3, Buffer.concat([zero, y])])],
    ['x as an array', withChange([-2, [...x]])],
    ['x as text', withChange([-2, 'x'.repeat(32)])],
    ['no y', cbor(new Map(good.slice(0, 4)))],
    ['no algorithm', cbor(new Map(good.filter(([label]) => label !== 3)))],
    ['an array', cbor([1, 2, 3])],
  ];
  for (const [name, publicKey] of wrong) {
    assert.deepEqual(await keyOnly(publicKey), { ok: false, why: 'algorithm' }, name);
  }
});

const rsaKey = (modulus: Uint8Array, exponent: Uint8Array): Buffer =>
  cbor(
    new Map<Cbor, Cbor>([
      [1, 3],
      [3, -257],
      [-1, modulus],
      [-2, exponent],
    ]),
  );

test('passkey: an RSA key that anyone could sign for is refused [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const keyOnly = (publicKey: Uint8Array) => enrol(device, { publicKey });
  const usual = Buffer.of(1, 0, 1);
  const modulus = (bytes: number) => Buffer.alloc(bytes, 0xff);
  for (const bytes of [256, 384, 512]) {
    assert.equal((await keyOnly(rsaKey(modulus(bytes), usual))).ok, true, String(bytes));
  }
  // The largest key there is: 4,096 bits, with an exponent of 64.
  const largest = await keyOnly(rsaKey(modulus(512), Buffer.alloc(8, 0xff)));
  assert.ok(largest.ok);
  assert.equal(largest.credential.publicKey.length, 533);

  const wrong: [string, Uint8Array][] = [
    ...[0, 1, 2, 3, 17].map((exponent): [string, Uint8Array] => [
      `exponent ${String(exponent)}`,
      rsaKey(modulus(256), Buffer.of(exponent)),
    ]),
    ['exponent 65535', rsaKey(modulus(256), Buffer.of(0xff, 0xff))],
    ['exponent 65538', rsaKey(modulus(256), Buffer.of(1, 0, 2))],
    ['no exponent', rsaKey(modulus(256), new Uint8Array())],
    ['exponent with a zero before it', rsaKey(modulus(256), Buffer.of(0, 1, 0, 1))],
    ['exponent of 72 bits', rsaKey(modulus(256), Buffer.alloc(9, 0xff))],
    ['modulus of 1,024 bits', rsaKey(modulus(128), usual)],
    ['modulus of 2,040 bits', rsaKey(modulus(255), usual)],
    [
      'modulus of 1,024 bits after zeros',
      rsaKey(Buffer.concat([new Uint8Array(128), modulus(128)]), usual),
    ],
    ['modulus of 4,104 bits', rsaKey(modulus(513), usual)],
  ];
  for (const [name, publicKey] of wrong) {
    assert.deepEqual(await keyOnly(publicKey), { ok: false, why: 'algorithm' }, name);
  }
  // 300,000 bits are longer than any answer may be.
  assert.deepEqual(await keyOnly(rsaKey(modulus(37_500), usual)), { ok: false, why: 'form' });
});

/**
 * The points of Ed25519 whose order is 1, 2, 4 or 8, in every writing: for such a key one
 * signature fits every message, or one in eight. The last bit of each is the sign of x.
 */
const smallOrder = [
  '0100000000000000000000000000000000000000000000000000000000000000',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  '0000000000000000000000000000000000000000000000000000000000000000',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  // 0 and 1 once more, with the prime of the field added.
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
];

test('passkey: a key of Ed25519 that anyone could sign for is refused [SR-P1-019]', async () => {
  const device = softwareAuthenticator({ algorithm: 'EdDSA' });
  const refused = { ok: false, why: 'algorithm' };
  const keyOf = (x: Uint8Array): Buffer =>
    cbor(
      new Map<Cbor, Cbor>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, x],
      ]),
    );
  const own = device.keys.publicKey.subarray(10);
  assert.equal((await enrol(device, { publicKey: keyOf(own) })).ok, true);
  for (const point of smallOrder) {
    const x = Buffer.from(point, 'hex');
    assert.deepEqual(await enrol(device, { publicKey: keyOf(x) }), refused, point);
    x.writeUInt8(x.readUInt8(31) | 0x80, 31);
    assert.deepEqual(await enrol(device, { publicKey: keyOf(x) }), refused, `${point}, signed`);
  }
  // The signature that fits every message under the first of them: that point, and 0.
  const identity = Buffer.from(smallOrder[0] ?? '', 'hex');
  const constant = Buffer.concat([identity, new Uint8Array(32)]);
  const attestation = new Map<Cbor, Cbor>([
    ['alg', -8],
    ['sig', constant],
  ]);
  const forged = { publicKey: keyOf(identity), format: 'packed', attestation };
  // Node itself takes no signature of such a key, and is asked before our own list is.
  assert.deepEqual(await enrol(device, forged), { ok: false, why: 'signature' });
  // The curve for agreeing on keys (4) in place of the one for signing (6).
  const otherCurve = Buffer.from(device.keys.publicKey);
  assert.equal(otherCurve.readUInt8(6), 6);
  otherCurve.writeUInt8(4, 6);
  assert.deepEqual(await enrol(device, { publicKey: otherCurve }), refused);
});

/** Two numbers as a signature of ES256 holds them. */
const der = (...numbers: Buffer[]): Buffer => {
  const held = Buffer.concat(
    numbers.map((number) => Buffer.concat([Buffer.of(0x02, number.length), number])),
  );
  return Buffer.concat([Buffer.of(0x30, held.length), held]);
};

test('passkey: a signature of ES256 in another writing is refused [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const credential = await enrolled(device);
  const challenge = newChallenge();
  const place = { challenge, origin, relyingParty };
  /** A right signature whose first number asks for the zero before it, or does without. */
  const signedWith = (hasZero: boolean) => {
    for (;;) {
      const answer = device.signIn(ceremony(challenge));
      const signature = Buffer.from(answer.response.signature, 'base64url');
      const length = signature.readUInt8(3);
      if (length === (hasZero ? 33 : 32)) {
        const first = signature.subarray(4, 4 + length);
        return { answer, first, second: signature.subarray(6 + length) };
      }
    }
  };
  const verify = (answer: SignInAnswer, signature: Buffer) => {
    const response = { ...answer.response, signature: signature.toString('base64url') };
    return verifiedSignIn({ ...place, answer: { ...answer, response }, credential });
  };
  const refused = { ok: false, why: 'signature' };
  const high = signedWith(true);
  assert.equal((await verify(high.answer, der(high.first, high.second))).ok, true);
  // Without its zero the number is negative.
  assert.deepEqual(await verify(high.answer, der(high.first.subarray(1), high.second)), refused);
  // 33 bytes that begin with 1 in place of that zero: more than any such number can be.
  const tooHigh = Buffer.concat([Buffer.of(1), high.first.subarray(1)]);
  assert.deepEqual(await verify(high.answer, der(tooHigh, high.second)), refused);
  const low = signedWith(false);
  assert.equal((await verify(low.answer, der(low.first, low.second))).ok, true);
  // With a zero that it does not need, and with its length in two bytes (81 20) for one (20).
  const longer = Buffer.concat([Buffer.of(0), low.first]);
  assert.deepEqual(await verify(low.answer, der(longer, low.second)), refused);
  const written = der(low.first, low.second);
  const longLength = Buffer.concat([
    Buffer.of(0x30, written.readUInt8(1) + 1, 0x02, 0x81),
    written.subarray(3),
  ]);
  assert.deepEqual(await verify(low.answer, longLength), refused);
  const longWhole = Buffer.concat([Buffer.of(0x30, 0x81), written.subarray(1)]);
  assert.deepEqual(await verify(low.answer, longWhole), refused);
});

test('passkey: an attestation that was not asked for is refused [FR-P1-124]', async () => {
  const device = softwareAuthenticator();
  assert.equal((await enrol(device)).ok, true);
  const certificates = new Map([['x5c', [new Uint8Array(4)]]]);
  for (const format of ['packed', 'tpm', 'android-key', 'apple', 'fido-u2f', 'android-safetynet']) {
    const changes = { format, attestation: certificates };
    assert.deepEqual(await enrol(device, changes), { ok: false, why: 'form' }, format);
  }
  // A maker's certificate in good order: the library alone would accept it.
  const certified = { format: 'packed', certified: true };
  assert.deepEqual(await enrol(device, certified), { ok: false, why: 'form' });
  const statement = { attestation: new Map([['note', 1]]) };
  assert.deepEqual(await enrol(device, statement), { ok: false, why: 'form' });
});

test('passkey: an attestation object is whole, ends where it ends, and holds bytes [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const challenge = newChallenge();
  const answer = device.enrol(ceremony(challenge));
  const object = Buffer.from(answer.response.attestationObject, 'base64url');
  const verify = (changed: Uint8Array) => {
    const attestationObject = Buffer.from(changed).toString('base64url');
    const response = { ...answer.response, attestationObject };
    const place = { challenge, origin, relyingParty };
    return verifiedEnrolment({ ...place, answer: { ...answer, response } });
  };
  assert.equal((await verify(object)).ok, true);
  const refused = { ok: false, why: 'form' };
  for (const after of [Buffer.of(0), Buffer.of(0xff), Buffer.of(0xa0), object]) {
    assert.deepEqual(await verify(Buffer.concat([object, after])), refused);
  }
  assert.deepEqual(await verify(object.subarray(0, -1)), refused);

  // The empty statement (a0) as an empty array (80), as nothing (f6) and as 0.
  const at = object.indexOf('attStmt') + 'attStmt'.length;
  assert.equal(object[at], 0xa0);
  for (const statement of [0x80, 0xf6, 0x00]) {
    const changed = Buffer.from(object);
    changed.writeUInt8(statement, at);
    assert.deepEqual(await verify(changed), refused, String(statement));
  }
  // A number of 8,000,000,000 in place of the authenticator data, never taken for a size.
  const number = Buffer.from('1b00000001dcd65000', 'hex');
  const start = object.indexOf('authData') + 'authData'.length;
  assert.deepEqual(await verify(Buffer.concat([object.subarray(0, start), number])), refused);
  const list = cbor([1, 2, 3]);
  assert.deepEqual(await verify(Buffer.concat([object.subarray(0, start), list])), refused);
});

/** Every text with one bit of its bytes changed. */
function* changedBits(text: string): Generator<string> {
  const bytes = Buffer.from(text, 'base64url');
  for (let bit = 0; bit < bytes.length * 8; bit += 1) {
    const changed = Buffer.from(bytes);
    const at = Math.floor(bit / 8);
    changed.writeUInt8(changed.readUInt8(at) ^ (1 << (bit % 8)), at);
    yield changed.toString('base64url');
  }
}

test('passkey: one changed bit anywhere in a sign-in refuses it [SR-P1-019]', async () => {
  for (const algorithm of algorithms) {
    const device = softwareAuthenticator({ algorithm });
    const credential = await enrolled(device);
    const challenge = newChallenge();
    const answer = device.signIn(ceremony(challenge));
    const verify = (response: object) =>
      verifiedSignIn({
        answer: { ...answer, response: { ...answer.response, ...response } },
        challenge,
        origin,
        relyingParty,
        credential,
      });
    assert.equal((await verify({})).ok, true);
    for (const [name, expected] of [
      ['authenticatorData', ['form', 'relying_party', 'signature', 'user_verification']],
      ['clientDataJSON', ['challenge', 'form', 'origin', 'signature']],
      ['signature', ['signature']],
    ] as const) {
      const whys = new Set<string>();
      for (const changed of changedBits(answer.response[name])) {
        const result = await verify({ [name]: changed });
        whys.add(result.ok ? `accepted ${changed}` : result.why);
      }
      assert.deepEqual([...whys].sort(), expected, name);
    }
  }
});

test('passkey: fields that nobody knows are left out, and change nothing [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const challenge = newChallenge();
  const extra = { note: 'x', response: undefined, authenticatorAttachment: 7 };
  const clientData = { crossOrigin: false, other_keys_can_be_added_here: 'x' };

  const answer = device.enrol(ceremony(challenge), { clientData });
  const enrolment = await verifiedEnrolment({
    answer: { ...extra, ...answer, response: { ...answer.response, publicKey: 7, note: 'x' } },
    challenge,
    origin,
    relyingParty,
  });
  assert.ok(enrolment.ok);
  assert.deepEqual(Object.keys(enrolment.credential).sort(), [
    'counter',
    'id',
    'model',
    'publicKey',
    'syncable',
    'synced',
    'transports',
  ]);

  const signed = device.signIn(ceremony(challenge), { clientData });
  const signedIn = await verifiedSignIn({
    answer: { ...extra, ...signed, response: { ...signed.response, userHandle: 7 } },
    challenge,
    origin,
    relyingParty,
    credential: enrolment.credential,
  });
  assert.deepEqual(signedIn, { ok: true, counter: 2, synced: false });
});

test('passkey: an enrolled id is the one in the authenticator data, up to 1,023 bytes [FR-P1-124]', async () => {
  const one = softwareAuthenticator();
  const challenge = newChallenge();
  const ask = { challenge, origin, relyingParty };
  const answer = one.enrol(ceremony(challenge));
  const { id } = softwareAuthenticator();
  const renamed = { ...answer, id, rawId: id };
  assert.deepEqual(await verifiedEnrolment({ ...ask, answer: renamed }), {
    ok: false,
    why: 'form',
  });

  const longest = softwareAuthenticator({ idLength: 1023 });
  assert.equal((await enrol(longest)).ok, true);
  assert.equal((await signIn(longest, await enrolled(longest))).ok, true);
  for (const idLength of [0, 1024, 2000]) {
    const device = softwareAuthenticator({ idLength });
    assert.deepEqual(await enrol(device), { ok: false, why: 'form' }, String(idLength));
  }

  // The same person enrols twice: the second is another credential, unless it was excluded.
  assert.notEqual((await enrolled(one)).id, (await enrolled(softwareAuthenticator())).id);
});

interface AnyAnswer {
  id: string;
  response: { clientDataJSON: string };
}

/** What a stranger may send in place of an answer; `good` is one that would be accepted. */
function hostile(good: AnyAnswer, fields: string[]): [name: string, answer: unknown][] {
  const inside = (name: string, value: unknown): object => ({
    ...good,
    response: { ...good.response, [name]: value },
  });
  const wrongTypes: unknown[] = [undefined, null, 7, true, '', {}, [], ['AA'], 'not base64url!'];
  const million = 'A'.repeat(1024 * 1024);
  const nested = Buffer.alloc(45_000, 0x81).toString('base64url');
  // An array that says it holds 2^53 things.
  const endless = Buffer.from('9b001fffffffffffff', 'hex').toString('base64url');
  const throwing = {
    ...good,
    get response(): unknown {
      throw new Error('hostile');
    },
  };
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  return [
    ...[undefined, null, 7, 'text', true, [], {}, () => 7, Symbol('a'), 7n].map(
      (answer): [string, unknown] => [`answer ${typeof answer}`, answer],
    ),
    ['a promise', Promise.resolve(good)],
    ['a getter that throws', throwing],
    ['a revoked proxy', revocable.proxy],
    ['a response of the wrong type', { ...good, response: 7 }],
    ['no response', { ...good, response: null }],
    ['another type of credential', { ...good, type: 'password' }],
    ['another raw id', { ...good, rawId: 'AQIDBA' }],
    ['an id of 2,000 bytes', { ...good, ...ids(Buffer.alloc(2000).toString('base64url')) }],
    ['an id with padding', { ...good, ...ids(`${good.id}=`) }],
    ...wrongTypes.map((id): [string, unknown] => [
      'an id of the wrong type',
      { ...good, ...ids(id) },
    ]),
    ...fields.flatMap((name) => [
      ...wrongTypes.map((value): [string, unknown] => [`${name} wrong`, inside(name, value)]),
      [`${name} of 1 MiB`, inside(name, million)] as [string, unknown],
      [`${name} with padding`, inside(name, `${textIn(good.response, name)}==`)] as [
        string,
        unknown,
      ],
      [`${name} nested deeply`, inside(name, nested)] as [string, unknown],
      [`${name} without end`, inside(name, endless)] as [string, unknown],
    ]),
    ...['null', '[]', '7', '"a"', '{', '{}', '{"type":7}'].map((text): [string, unknown] => [
      `client data ${text}`,
      inside('clientDataJSON', Buffer.from(text).toString('base64url')),
    ]),
  ];
}

const textIn = (response: object, name: string): string =>
  String(new Map<string, unknown>(Object.entries(response)).get(name));

const ids = (id: unknown): object => ({ id, rawId: id });

async function refusedAtOnce(
  name: string,
  verify: () => Promise<{ ok: boolean; why?: string }>,
  why = 'form',
): Promise<void> {
  const start = performance.now();
  const result = await verify();
  const took = performance.now() - start;
  assert.deepEqual(result, { ok: false, why }, name);
  assert.ok(took < 50, `${name}: ${took.toFixed(1)} ms`);
}

test('passkey: a hostile answer is refused as a form, at once and without a throw [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const credential = await enrolled(device);
  await signIn(device, credential);
  const challenge = newChallenge();
  const ask = { challenge, origin, relyingParty };

  const enrolment = device.enrol(ceremony(challenge));
  for (const [name, answer] of hostile(enrolment, ['clientDataJSON', 'attestationObject'])) {
    await refusedAtOnce(`enrolment, ${name}`, () => verifiedEnrolment({ ...ask, answer }));
  }
  const transports = [7, 'usb', {}, [7], ['USB '], ['a'.repeat(33)], Array(17).fill('usb')];
  for (const value of transports) {
    const response = { ...enrolment.response, transports: value };
    const answer = { ...enrolment, response };
    await refusedAtOnce('transports', () => verifiedEnrolment({ ...ask, answer }));
  }
  const signed = device.signIn(ceremony(challenge));
  const fields = ['clientDataJSON', 'authenticatorData', 'signature'];
  for (const [name, answer] of hostile(signed, fields)) {
    // Nine bytes that no signature begins with, and the only ones of these within the bounds.
    const why = name === 'signature without end' ? 'signature' : 'form';
    await refusedAtOnce(
      `sign-in, ${name}`,
      () => verifiedSignIn({ ...ask, answer, credential }),
      why,
    );
  }
});

/** The middle of twenty times, so that a pause of the machine decides nothing. */
async function median(verify: () => Promise<unknown>): Promise<number> {
  const times: number[] = [];
  for (let time = 0; time < 20; time += 1) {
    const start = performance.now();
    await verify();
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[10] ?? Infinity;
}

/** An array of so many empty texts or bytes, each a value that a reader has to make. */
const manyOf = (empty: number, count: number): Buffer =>
  Buffer.concat([Buffer.of(0x99, count >> 8, count & 0xff), Buffer.alloc(count, empty)]);

test('passkey: each field is bounded, so that nobody can make us read for long [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const credential = await enrolled(device);
  const challenge = newChallenge();
  const place = { challenge, origin, relyingParty };
  const refused = { ok: false, why: 'form' };

  /** The client data of `size` bytes: `fit` is the length of the rest. */
  const padded = (type: string, size: number) => {
    const without = JSON.stringify({ type, challenge, origin, padding: '' }).length;
    return { clientData: { padding: 'x'.repeat(size - without) } };
  };
  const extended = (size: number) => ({
    // A byte string that fills the rest: 37 bytes stand before it, and 3 are its length.
    extensions: cbor(new Map([[1, Buffer.alloc(size - 37 - 5)]])),
  });
  const signedIn = (changes: Partial<Statement>) =>
    verifiedSignIn({ ...place, answer: device.signIn(ceremony(challenge), changes), credential });
  assert.equal((await signedIn(padded('webauthn.get', 4096))).ok, true);
  assert.deepEqual(await signedIn(padded('webauthn.get', 4097)), refused);
  assert.equal((await signedIn(extended(2048))).ok, true);
  assert.deepEqual(await signedIn(extended(2049)), refused);

  const enrolling = (changes: Partial<EnrolmentStatement>) => {
    const answer = device.enrol(ceremony(challenge), changes);
    const size = Buffer.from(answer.response.attestationObject, 'base64url').length;
    return { size, verify: () => verifiedEnrolment({ ...place, answer }) };
  };
  assert.equal((await enrolling(padded('webauthn.create', 4096)).verify()).ok, true);
  assert.deepEqual(await enrolling(padded('webauthn.create', 4097)).verify(), refused);
  const full = (more: number) =>
    enrolling({ extensions: cbor(new Map([[1, Buffer.alloc(3896 + more)]])) });
  assert.equal(full(0).size, 4096);
  assert.equal((await full(0).verify()).ok, true);
  assert.equal(full(1).size, 4097);
  assert.deepEqual(await full(1).verify(), refused);

  // A signature of RSA with 4,096 bits is the longest there is.
  const answer = device.signIn(ceremony(challenge));
  const withSignature = (signature: Uint8Array) => () =>
    verifiedSignIn({
      ...place,
      answer: {
        ...answer,
        response: { ...answer.response, signature: Buffer.from(signature).toString('base64url') },
      },
      credential,
    });
  const why = async (length: number) => {
    const result = await withSignature(Buffer.alloc(length))();
    return result.ok ? 'accepted' : result.why;
  };
  assert.equal(await why(512), 'signature');
  assert.equal(await why(513), 'form');

  const junk = {
    sign: () => Buffer.alloc(8),
    algorithm: -7,
    publicKey: Buffer.of(),
    spki: Buffer.of(),
  };
  const slow: [string, () => Promise<{ ok: boolean }>][] = [];
  for (const empty of [0x40, 0x60, 0x80]) {
    for (const count of [47_000, 2_000]) {
      const extensions = manyOf(empty, count);
      const changes = { extensions, signer: junk };
      slow.push([`sign-in, ${String(count)} of ${String(empty)}`, () => signedIn(changes)]);
    }
    for (const count of [47_000, 3_800]) {
      const { verify } = enrolling({ extensions: manyOf(empty, count), userVerified: false });
      slow.push([`enrolment, ${String(count)} of ${String(empty)}`, verify]);
    }
  }
  // Sequences of very many numbers, and of sequences in sequences.
  for (const [name, bytes] of [
    [
      'numbers',
      Buffer.concat([Buffer.from('3082b6d0', 'hex'), Buffer.from('020101'.repeat(15_600), 'hex')]),
    ],
    [
      'numbers that fit',
      Buffer.concat([Buffer.from('308201fb', 'hex'), Buffer.from('020101'.repeat(169), 'hex')]),
    ],
    ['nested', Buffer.from('3080'.repeat(23_000), 'hex')],
    ['nested that fit', Buffer.from('3080'.repeat(256), 'hex')],
  ] as const) {
    slow.push([`signature, ${name}`, withSignature(bytes)]);
  }
  for (const [name, verify] of slow) {
    assert.equal((await verify()).ok, false, name);
    const time = await median(verify);
    assert.ok(time < 50, `${name}: ${time.toFixed(1)} ms`);
  }
});

test('passkey: a refusal is one of our words and nothing else [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const credential = await enrolled(device);
  // The library repeats each of these in its own message.
  const marked: Partial<Statement>[] = [
    { origin: 'https://marker-in-the-answer.test' },
    { type: 'marker-in-the-answer' },
    { challenge: 'marker-in-the-answer' },
    { clientData: { tokenBinding: { status: 'marker-in-the-answer' } } },
    { clientData: { crossOrigin: true, topOrigin: 'https://marker-in-the-answer.test' } },
  ];
  const words = new Set(['origin', 'challenge', 'form']);
  for (const changes of marked) {
    for (const result of [
      await enrol(device, changes),
      await signIn(device, credential, changes),
    ]) {
      assert.deepEqual(Object.keys(result), ['ok', 'why']);
      assert.ok(!result.ok && words.has(result.why), JSON.stringify(result));
    }
  }
  const unknownFormat = await enrol(device, { format: 'marker-in-the-answer' });
  assert.deepEqual(unknownFormat, { ok: false, why: 'form' });
});

test('passkey: neither ceremony reads the clock or the network [SR-P1-019]', async (t: TestContext) => {
  const used: string[] = [];
  const RealDate = Date;
  t.mock.method(globalThis, 'fetch', () => {
    used.push('fetch');
    return Promise.reject(new Error('no network'));
  });
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args) => {
      used.push('new Date');
      return Reflect.construct(target, args) as Date;
    },
    get: (target, name) => {
      if (name === 'now') used.push('Date.now');
      return Reflect.get(target, name) as unknown;
    },
  });
  t.after(() => {
    globalThis.Date = RealDate;
  });
  const device = softwareAuthenticator();
  const credential = await enrolled(device);
  assert.equal((await enrol(device, { format: 'packed' })).ok, true);
  assert.equal((await signIn(device, credential)).ok, true);
  assert.equal((await enrol(device, { format: 'packed', certified: true })).ok, false);
  globalThis.Date = RealDate;
  assert.deepEqual(used, []);
});
