import { createHash } from 'node:crypto';
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import {
  COSEALG,
  decodeAttestationObject,
  decodeClientDataJSON,
  decodeCredentialPublicKey,
  isoCBOR,
} from '@simplewebauthn/server/helpers';
import { enrolmentAnswer, signInAnswer } from './answer.ts';
import { isChallenge, sameCredential } from './identifiers.ts';
import { algorithmLabel, algorithms, isSoundKey, longestKey } from './keys.ts';
import { isStrictDer } from './signature.ts';
import type { Credential, Expected, Refused, Why } from './types.ts';

export type Enrolment = { ok: true; credential: Credential } | Refused;
export type SignIn = { ok: true; counter: number; synced: boolean } | Refused;

type Place = Omit<Expected, 'answer'>;
type StoredCredential = Pick<Credential, 'id' | 'publicKey' | 'counter' | 'syncable'>;

const refused = (why: Why): Refused => ({ ok: false, why });

/** Verifies the answer to `enrolmentOptions`. */
export async function verifiedEnrolment({ answer, ...place }: Expected): Promise<Enrolment> {
  const wrongPlace = whyWrong(place);
  if (wrongPlace !== null) return refused(wrongPlace);
  let sent;
  let data;
  try {
    sent = enrolmentAnswer(answer);
    data = unattestedData(bytesOf(sent.response.attestationObject));
  } catch {
    return refused('form');
  }
  if (data === null) return refused('form');
  const { clientDataJSON, transports } = sent.response;
  const wrongKey = whyWrongKey(data);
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
    if (wrongKey !== null) return refused(wrongKey);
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
    return refused(whyThrown(place, 'webauthn.create', clientDataJSON, data) ?? wrongKey ?? 'form');
  }
}

/**
 * Verifies the answer to `signInOptions` against the credential that the answer names. Throws
 * when the stored credential is none: that is the fault of the caller, and no answer.
 */
export async function verifiedSignIn({
  answer,
  credential,
  ...place
}: Expected & { credential: StoredCredential }): Promise<SignIn> {
  const stored = checkedCredential(credential);
  const wrongPlace = whyWrong(place);
  if (wrongPlace !== null) return refused(wrongPlace);
  let sent;
  try {
    sent = signInAnswer(answer);
  } catch {
    return refused('form');
  }
  const { clientDataJSON, authenticatorData, signature } = sent.response;
  const whyNot = (): Why | null =>
    whyThrown(place, 'webauthn.get', clientDataJSON, bytesOf(authenticatorData));
  if (stored.algorithm === COSEALG.ES256 && !isStrictDer(bytesOf(signature))) {
    return refused(whyNot() ?? 'signature');
  }
  try {
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response: sent,
      expectedChallenge: place.challenge,
      expectedOrigin: place.origin,
      expectedRPID: place.relyingParty.id,
      requireUserVerification: true,
      credential: {
        id: credential.id,
        publicKey: stored.publicKey,
        // The library compares the counter before the signature, so anyone could make it
        // report a copied passkey. With 0 it compares nothing, and it is done below.
        counter: 0,
      },
    });
    if (!verified || !sameCredential(sent.id, credential.id)) return refused('signature');
    if (isEmbedded(clientDataJSON)) return refused('origin');
    const { newCounter: counter, credentialDeviceType, credentialBackedUp } = authenticationInfo;
    if ((credentialDeviceType === 'multiDevice') !== credential.syncable) return refused('backup');
    const neverCounts = counter === 0 && credential.counter === 0;
    if (counter <= credential.counter && !neverCounts) return refused('counter');
    return { ok: true, counter, synced: credentialBackedUp };
  } catch {
    return refused(whyNot() ?? 'form');
  }
}

const bytesOf = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(text, 'base64url'));

interface StoredKey {
  publicKey: Uint8Array<ArrayBuffer>;
  algorithm: unknown;
}

/** The key of a stored credential and its algorithm, once all of the credential is right. */
function checkedCredential({ publicKey, counter, syncable }: StoredCredential): StoredKey {
  const key = isBoolean(syncable) && isCounter(counter) ? soundKey(publicKey) : null;
  if (key === null) throw new TypeError('not a stored credential');
  return key;
}

const isBoolean = (value: unknown): boolean => typeof value === 'boolean';
const isCounter = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

function soundKey(stored: unknown): StoredKey | null {
  if (!(stored instanceof Uint8Array) || stored.length > longestKey) return null;
  const publicKey = new Uint8Array(stored);
  try {
    const key: unknown = decodeCredentialPublicKey(publicKey);
    return isSoundKey(key) ? { publicKey, algorithm: key.get(algorithmLabel) } : null;
  } catch {
    return null;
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
 * The authenticator data of an attestation object that comes without attestation, or attested
 * by the credential's own key, which a browser passes on. Null for any other: its statement
 * holds certificates, which nobody asked for and which the library would check by the clock
 * and over the network. Throws for what is no CBOR.
 */
function unattestedData(object: Uint8Array<ArrayBuffer>): Uint8Array | null {
  const decoded = decodeAttestationObject(object);
  const format = decoded.get('fmt');
  const statement: unknown = decoded.get('attStmt');
  const data: unknown = decoded.get('authData');
  if (!(statement instanceof Map) || !(data instanceof Uint8Array)) return null;
  const isUnattested =
    format === 'none' ? statement.size === 0 : format === 'packed' && !statement.has('x5c');
  return isUnattested && endsWithItsValue(object) ? data : null;
}

/** Whether nothing follows the value: then it cannot be read once its last byte is gone. */
function endsWithItsValue(object: Uint8Array<ArrayBuffer>): boolean {
  try {
    isoCBOR.decodeFirst(object.slice(0, -1));
    return false;
  } catch {
    return true;
  }
}

/** Where authenticator data holds what (WebAuthn, sections 6.1 and 6.5.1). */
const layout = { host: 0, flags: 32, idLength: 53, id: 55 };

/** What is wrong with the key in the authenticator data of an enrolment. */
function whyWrongKey(data: Uint8Array): Why | null {
  try {
    const length = Buffer.from(data).readUInt16BE(layout.idLength);
    const key: unknown = decodeCredentialPublicKey(data.slice(layout.id + length));
    return isSoundKey(key) ? null : 'algorithm';
  } catch {
    return 'form';
  }
}

/** Whether the page stood inside a page of another site. The library accepts that. */
function isEmbedded(clientDataJSON: string): boolean {
  const stated: { crossOrigin?: unknown; topOrigin?: unknown } =
    decodeClientDataJSON(clientDataJSON);
  const { crossOrigin = false, topOrigin } = stated;
  return crossOrigin !== false || topOrigin !== undefined;
}

/**
 * Names the reason after an answer was refused, in the order in which the library compares.
 * It only names, and it reads the authenticator data at its fixed places alone.
 */
function whyThrown(
  { challenge, origin, relyingParty }: Place,
  type: string,
  clientDataJSON: string,
  data: Uint8Array,
): Why | null {
  try {
    const stated = decodeClientDataJSON(clientDataJSON);
    if (![stated.type, stated.challenge, stated.origin].every(isAnyText)) return 'form';
    // The challenge of an enrolment is none of a sign-in, and the other way round.
    if (stated.type !== type || stated.challenge !== challenge) return 'challenge';
    if (stated.origin !== origin || isEmbedded(clientDataJSON)) return 'origin';
  } catch {
    return 'form';
  }
  const flags = data[layout.flags];
  if (flags === undefined) return 'form';
  const host = createHash('sha256').update(relyingParty.id).digest();
  if (!host.equals(data.subarray(layout.host, layout.flags))) return 'relying_party';
  // The person was there (01), and was verified (04).
  return (flags & 0x05) === 0x05 ? null : 'user_verification';
}

const isAnyText = (value: unknown): boolean => typeof value === 'string';
