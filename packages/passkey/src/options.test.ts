import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enrolmentOptions, newChallenge, signInOptions } from './index.ts';

const relyingParty = { id: 'firm.example.test', name: 'The hub' };
const user = { handle: 'u_0123456789abcdef', name: 'Sample person', displayName: 'Sample' };

test('passkey: the options of an enrolment ask for a verified user and no attestation [FR-P1-010, FR-P1-124, SR-P1-019]', () => {
  const challenge = newChallenge();
  const exclude = [{ id: 'AQIDBA==', transports: ['usb'] }, { id: 'AQIDBQ' }];
  assert.deepEqual(enrolmentOptions({ relyingParty, user, exclude, challenge }), {
    challenge,
    rp: { id: 'firm.example.test', name: 'The hub' },
    // The bytes of the handle, which the browser wants in base64url.
    user: { id: 'dV8wMTIzNDU2Nzg5YWJjZGVm', name: 'Sample person', displayName: 'Sample' },
    pubKeyCredParams: [
      { type: 'public-key', alg: -8 },
      { type: 'public-key', alg: -7 },
      { type: 'public-key', alg: -257 },
    ],
    timeout: 300_000,
    attestation: 'none',
    excludeCredentials: [
      { type: 'public-key', id: 'AQIDBA', transports: ['usb'] },
      { type: 'public-key', id: 'AQIDBQ' },
    ],
    authenticatorSelection: {
      residentKey: 'preferred',
      requireResidentKey: false,
      userVerification: 'required',
    },
  });
});

test('passkey: the options of a sign-in ask for a verified user [FR-P1-010, SR-P1-019]', () => {
  const challenge = newChallenge();
  const allow = [{ id: 'AQIDBA==', transports: ['hybrid', 'internal'] }];
  assert.deepEqual(signInOptions({ relyingParty, allow, challenge }), {
    challenge,
    rpId: 'firm.example.test',
    allowCredentials: [{ type: 'public-key', id: 'AQIDBA', transports: ['hybrid', 'internal'] }],
    timeout: 300_000,
    userVerification: 'required',
  });
  assert.deepEqual(signInOptions({ relyingParty, allow: [], challenge }).allowCredentials, []);
});

test('passkey: an email address, a weak challenge or a wrong id gives no options [FR-P1-124, SR-P1-019]', () => {
  const challenge = newChallenge();
  const withHandle = (handle: string) => (): unknown =>
    enrolmentOptions({ relyingParty, user: { ...user, handle }, exclude: [], challenge });
  assert.doesNotThrow(withHandle('a'.repeat(64)));
  for (const handle of ['person@example.test', '', 'a'.repeat(65), 'a b', 'é']) {
    assert.throws(withHandle(handle), { name: 'TypeError', message: 'not an opaque handle' });
  }
  assert.throws(
    () =>
      enrolmentOptions({
        relyingParty,
        // @ts-expect-error -- the type refuses it before it runs
        user: { ...user, handle: 'person@example.test' },
        exclude: [],
        challenge,
      }),
    TypeError,
  );

  const short = Buffer.alloc(31, 1).toString('base64url');
  for (const wrong of ['', 'challenge', short, `${challenge}=`, `${challenge}AA`]) {
    const refused = { name: 'TypeError', message: 'not a challenge' };
    const ask = { relyingParty, challenge: wrong };
    assert.throws(() => enrolmentOptions({ ...ask, user, exclude: [] }), refused);
    assert.throws(() => signInOptions({ ...ask, allow: [] }), refused);
  }
  for (const id of ['', 'AQID BA', Buffer.alloc(1024).toString('base64url')]) {
    const refused = { name: 'TypeError', message: 'not a credential id' };
    const ask = { relyingParty, challenge };
    assert.throws(() => enrolmentOptions({ ...ask, user, exclude: [{ id }] }), refused);
    assert.throws(() => signInOptions({ ...ask, allow: [{ id }] }), refused);
  }
});
