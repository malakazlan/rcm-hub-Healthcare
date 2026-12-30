import assert from 'node:assert/strict';
import { test } from 'node:test';
import { softwareAuthenticator } from '@rcm/passkey-test';
import { answerIdentity, enrolmentOptions, newChallenge } from './index.ts';

const place = {
  challenge: newChallenge(),
  origin: 'https://firm.example.test',
  relyingParty: 'firm.example.test',
};

test('passkey: an answer names its passkey and, when it says so, its person [FR-P1-124, SR-P1-019]', () => {
  const device = softwareAuthenticator();
  const answer = device.signIn(place);
  const saying = (userHandle: unknown): object => ({
    ...answer,
    response: { ...answer.response, userHandle },
  });
  const nameless = { id: device.id };
  assert.deepEqual(answerIdentity(answer), nameless);
  assert.deepEqual(answerIdentity(saying(undefined)), nameless);
  assert.deepEqual(answerIdentity(saying(null)), nameless);

  // The handle comes back as `enrolmentOptions` was given it, not as the browser carries it.
  const { user } = enrolmentOptions({
    relyingParty: { id: place.relyingParty, name: 'The hub' },
    user: { handle: 'u_0123456789abcdef', name: 'Sample person', displayName: 'Sample' },
    exclude: [],
    challenge: place.challenge,
  });
  assert.equal(user.id, 'dV8wMTIzNDU2Nzg5YWJjZGVm');
  const named = { id: device.id, userHandle: 'u_0123456789abcdef' };
  assert.deepEqual(answerIdentity(saying(user.id)), named);
  const longest = 'h'.repeat(64);
  assert.deepEqual(answerIdentity(saying(Buffer.from(longest).toString('base64url'))), {
    id: device.id,
    userHandle: longest,
  });

  // A handle that is none of ours is no missing handle: the whole answer is no answer.
  const encoded = (text: string): string => Buffer.from(text).toString('base64url');
  for (const wrong of [
    7,
    '',
    {},
    'dV8w=',
    'dV8x!',
    encoded('person@example.test'),
    encoded('h'.repeat(65)),
    Buffer.of(0xff).toString('base64url'),
  ]) {
    assert.equal(answerIdentity(saying(wrong)), null, JSON.stringify(wrong));
  }
});

test('passkey: who an answer is from is read under the bounds of a sign-in [SR-P1-019]', () => {
  const answer = softwareAuthenticator().signIn(place);
  assert.notEqual(answerIdentity(answer), null);
  const inside = (response: object): object => ({
    ...answer,
    response: { ...answer.response, ...response },
  });
  const throwing = {
    get id(): string {
      throw new Error('hostile');
    },
  };
  for (const wrong of [
    null,
    undefined,
    'text',
    {},
    throwing,
    Promise.resolve(answer),
    { ...answer, id: 7 },
    { ...answer, rawId: 'AQIDBA' },
    { ...answer, type: 'password' },
    { ...answer, response: null },
    inside({ signature: 'A'.repeat(1024 * 1024) }),
    inside({ clientDataJSON: undefined }),
    softwareAuthenticator({ idLength: 1024 }).signIn(place),
  ]) {
    assert.equal(answerIdentity(wrong), null);
  }
});
