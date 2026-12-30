import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  softwareAuthenticator,
  type Algorithm,
  type Authenticator,
  type EnrolmentStatement,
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
    [Number.NaN, 1],
    [-1, 0],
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
      // Two numbers in DER, which the library may fail to read; the others are plain bytes.
      ['signature', algorithm === 'ES256' ? ['form', 'signature'] : ['signature']],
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

async function refusedAsForm(
  name: string,
  verify: () => Promise<{ ok: boolean; why?: string }>,
): Promise<void> {
  const start = performance.now();
  const result = await verify();
  const took = performance.now() - start;
  assert.deepEqual(result, { ok: false, why: 'form' }, name);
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
    await refusedAsForm(`enrolment, ${name}`, () => verifiedEnrolment({ ...ask, answer }));
  }
  const transports = [7, 'usb', {}, [7], ['USB '], ['a'.repeat(33)], Array(17).fill('usb')];
  for (const value of transports) {
    const response = { ...enrolment.response, transports: value };
    const answer = { ...enrolment, response };
    await refusedAsForm('transports', () => verifiedEnrolment({ ...ask, answer }));
  }
  const signed = device.signIn(ceremony(challenge));
  const fields = ['clientDataJSON', 'authenticatorData', 'signature'];
  for (const [name, answer] of hostile(signed, fields)) {
    await refusedAsForm(`sign-in, ${name}`, () => verifiedSignIn({ ...ask, answer, credential }));
  }
});

test('passkey: an answer over 64 KiB is refused, whatever it says [SR-P1-019]', async () => {
  const device = softwareAuthenticator();
  const credential = await enrolled(device);
  /** The bytes of the client data that make the JSON text of the fields as long as asked. */
  const padded = async (length: number) => {
    const challenge = newChallenge();
    const sizeOf = (padding: number) => {
      const answer = device.signIn(ceremony(challenge), {
        clientData: { padding: 'x'.repeat(padding) },
      });
      const { id, rawId, type, response } = answer;
      return { answer, size: JSON.stringify({ id, rawId, type, response }).length };
    };
    let padding = Math.floor((length - sizeOf(0).size) * 0.75) - 8;
    let last = sizeOf(padding);
    while (last.size < length) last = sizeOf((padding += 1));
    const { answer, size } = last;
    return {
      size,
      result: await verifiedSignIn({ answer, challenge, origin, relyingParty, credential }),
    };
  };
  // The signature of ES256 is 70 to 72 bytes long, so the size is reached or passed by a few.
  const within = await padded(65_500);
  assert.ok(within.size <= 65_536, String(within.size));
  assert.equal(within.result.ok, true);
  const over = await padded(65_537);
  assert.deepEqual(over.result, { ok: false, why: 'form' });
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
