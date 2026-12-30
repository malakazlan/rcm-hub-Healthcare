import { createHash, createPublicKey } from 'node:crypto';
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import {
  cose,
  decodeAttestationObject,
  decodeClientDataJSON,
  decodeCredentialPublicKey,
  isoBase64URL,
  parseAuthenticatorData,
} from '@simplewebauthn/server/helpers';
import { enrolmentAnswer, signInAnswer } from './answer.ts';
import { isChallenge, sameCredential } from './identifiers.ts';
import type { Credential, Expected, Refused, Why } from './types.ts';

export type Enrolment = { ok: true; credential: Credential } | Refused;
export type SignIn = { ok: true; counter: number; synced: boolean } | Refused;

const { COSEALG, COSECRV, COSEKEYS, COSEKTY } = cose;

/** The three that WebAuthn asks of a site for everyone; Windows Hello may offer RS256 alone. */
export const algorithms: readonly number[] = [COSEALG.EdDSA, COSEALG.ES256, COSEALG.RS256];

type Place = Omit<Expected, 'answer'>;

const refused = (why: Why): Refused => ({ ok: false, why });

/** Verifies the answer to `enrolmentOptions`. */
export async function verifiedEnrolment({ answer, ...place }: Expected): Promise<Enrolment> {
  const wrongPlace = whyWrong(place);
  if (wrongPlace !== null) return refused(wrongPlace);
  let sent;
  let object;
  try {
    sent = enrolmentAnswer(answer);
    object = decodeAttestationObject(isoBase64URL.toBuffer(sent.response.attestationObject));
    if (!isUnattested(object)) return refused('form');
  } catch {
    return refused('form');
  }
  const { clientDataJSON, transports } = sent.response;
  try {
    const { verified, registrationInfo } = await verifyRegistrationResponse({
      response: sent,
      expectedChallenge: place.challenge,
      expectedOrigin: place.origin,
      expectedRPID: place.relyingParty.id,
      requireUserVerification: true,
      supportedAlgorithmIDs: [...algorithms],
    });
    if (!verified) return refused('signature');
    const { credential, credentialDeviceType, credentialBackedUp, aaguid } = registrationInfo;
    if (isEmbedded(clientDataJSON)) return refused('origin');
    if (credential.id !== sent.id) return refused('form');
    if (!isKeyOfItsAlgorithm(credential.publicKey)) return refused('algorithm');
    return {
      ok: true,
      credential: {
        id: credential.id,
        publicKey: credential.publicKey,
        counter: credential.counter,
        transports,
        syncable: credentialDeviceType === 'multiDevice',
        synced: credentialBackedUp,
        model: aaguid,
      },
    };
  } catch {
    return refused(whyThrown(place, 'webauthn.create', clientDataJSON, object.get('authData')));
  }
}

/** Verifies the answer to `signInOptions` against the credential that the answer names. */
export async function verifiedSignIn({
  answer,
  credential,
  ...place
}: Expected & {
  credential: Pick<Credential, 'id' | 'publicKey' | 'counter'>;
}): Promise<SignIn> {
  const wrongPlace = whyWrong(place);
  if (wrongPlace !== null) return refused(wrongPlace);
  let sent;
  try {
    sent = signInAnswer(answer);
  } catch {
    return refused('form');
  }
  const { clientDataJSON, authenticatorData, signature } = sent.response;
  try {
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response: sent,
      expectedChallenge: place.challenge,
      expectedOrigin: place.origin,
      expectedRPID: place.relyingParty.id,
      requireUserVerification: true,
      credential: {
        id: credential.id,
        publicKey: new Uint8Array(credential.publicKey),
        // The library compares the counter before the signature, so anyone could make it
        // report a copied passkey. With 0 it compares nothing, and it is done below.
        counter: 0,
      },
    });
    if (!verified || !sameCredential(sent.id, credential.id)) return refused('signature');
    if (!isWrittenStrictly(signature, credential.publicKey)) return refused('signature');
    if (isEmbedded(clientDataJSON)) return refused('origin');
    const { newCounter: counter, credentialBackedUp: synced } = authenticationInfo;
    const rises = counter > credential.counter && credential.counter >= 0;
    if (!rises && (counter !== 0 || credential.counter !== 0)) return refused('counter');
    return { ok: true, counter, synced };
  } catch {
    return refused(
      whyThrown(place, 'webauthn.get', clientDataJSON, isoBase64URL.toBuffer(authenticatorData)),
    );
  }
}

/**
 * What is missing in what the caller stated. The library would skip the comparison with an
 * empty relying party, and would find that nothing equals nothing.
 */
function whyWrong({ challenge, origin, relyingParty }: Place): Why | null {
  if (!isChallenge(challenge)) return 'challenge';
  if (!isText(origin)) return 'origin';
  return isText(relyingParty.id) ? null : 'relying_party';
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/**
 * Whether the answer comes without attestation, or attested by the credential's own key, which
 * a browser passes on. Any other statement holds certificates, which nobody asked for and
 * which the library would check by the clock and over the network.
 */
const isUnattested = (object: ReturnType<typeof decodeAttestationObject>): boolean =>
  object.get('fmt') === 'none' ||
  (object.get('fmt') === 'packed' && object.get('attStmt').get('x5c') === undefined);

/** Whether the page stood inside a page of another site. The library accepts that. */
function isEmbedded(clientDataJSON: string): boolean {
  const stated: { crossOrigin?: unknown; topOrigin?: unknown } =
    decodeClientDataJSON(clientDataJSON);
  const { crossOrigin = false, topOrigin } = stated;
  return crossOrigin !== false || topOrigin !== undefined;
}

/**
 * Whether a signature of ES256 is written in the one way of DER: a sequence (30) of two
 * numbers (02), none negative and none longer than it must be. The library reads others too.
 */
function isWrittenStrictly(signature: string, publicKey: Uint8Array): boolean {
  const algorithm = decodeCredentialPublicKey(new Uint8Array(publicKey)).get(COSEKEYS.alg);
  if (algorithm !== COSEALG.ES256) return true;
  const bytes = Buffer.from(signature, 'base64url');
  /** Where the number that begins at `at` ends. */
  const end = (at: number): number => {
    const [kind, length = 0, first = 0x80, second = 0] = bytes.subarray(at, at + 4);
    const isShortest = first !== 0 || length === 1 || second >= 0x80;
    return kind === 0x02 && length > 0 && first < 0x80 && isShortest ? at + 2 + length : NaN;
  };
  return bytes[0] === 0x30 && bytes[1] === bytes.length - 2 && end(end(2)) === bytes.length;
}

/** Whether a key is one its algorithm can use. The library finds out at the first sign-in. */
function isKeyOfItsAlgorithm(publicKey: Uint8Array): boolean {
  const key = new Map<number, unknown>(
    decodeCredentialPublicKey(new Uint8Array(publicKey)) as unknown as Map<number, unknown>,
  );
  const states = (kind: number, curve?: number): boolean =>
    key.get(COSEKEYS.kty) === kind && (curve === undefined || key.get(COSEKEYS.crv) === curve);
  const part = (label: number): string =>
    Buffer.from(key.get(label) as Uint8Array).toString('base64url');
  try {
    switch (key.get(COSEKEYS.alg)) {
      case COSEALG.ES256: {
        const jwk = { kty: 'EC', crv: 'P-256', x: part(COSEKEYS.x), y: part(COSEKEYS.y) };
        createPublicKey({ format: 'jwk', key: jwk });
        return states(COSEKTY.EC2, COSECRV.P256);
      }
      case COSEALG.EdDSA:
        createPublicKey({
          format: 'jwk',
          key: { kty: 'OKP', crv: 'Ed25519', x: part(COSEKEYS.x) },
        });
        return states(COSEKTY.OKP, COSECRV.ED25519);
      default: {
        const jwk = { kty: 'RSA', n: part(COSEKEYS.n), e: part(COSEKEYS.e) };
        const { asymmetricKeyDetails } = createPublicKey({ format: 'jwk', key: jwk });
        return states(COSEKTY.RSA) && (asymmetricKeyDetails?.modulusLength ?? 0) >= 2048;
      }
    }
  } catch {
    return false;
  }
}

/**
 * Names the reason after the library has refused, in the order in which it compares. It only
 * names: an answer that reaches it is refused whatever it finds.
 */
function whyThrown(
  { challenge, origin, relyingParty }: Place,
  type: string,
  clientDataJSON: string,
  authenticatorData: Uint8Array,
): Why {
  try {
    const stated = decodeClientDataJSON(clientDataJSON);
    if (![stated.type, stated.challenge, stated.origin].every(isAnyText)) return 'form';
    // The challenge of an enrolment is none of a sign-in, and the other way round.
    if (stated.type !== type || stated.challenge !== challenge) return 'challenge';
    if (stated.origin !== origin || isEmbedded(clientDataJSON)) return 'origin';
    const { rpIdHash, flags, credentialPublicKey } = parseAuthenticatorData(
      new Uint8Array(authenticatorData),
    );
    const host = createHash('sha256').update(relyingParty.id).digest();
    if (!host.equals(rpIdHash)) return 'relying_party';
    if (!flags.up || !flags.uv) return 'user_verification';
    if (credentialPublicKey === undefined) return 'form';
    const algorithm: unknown = decodeCredentialPublicKey(credentialPublicKey).get(COSEKEYS.alg);
    return typeof algorithm === 'number' && !algorithms.includes(algorithm) ? 'algorithm' : 'form';
  } catch {
    return 'form';
  }
}

const isAnyText = (value: unknown): boolean => typeof value === 'string';
