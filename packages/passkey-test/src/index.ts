import { createHash, randomBytes } from 'node:crypto';
import { cbor, type Cbor } from './cbor.ts';
import { certificate } from './certificate.ts';
import { keyPair, type Algorithm, type KeyPair } from './keys.ts';

export { cbor, type Cbor } from './cbor.ts';
export type { Algorithm, KeyPair } from './keys.ts';

/** What the page asked for: the challenge, and where the page stands. */
export interface Ceremony {
  challenge: string;
  origin: string;
  /** The host the passkey is made for. */
  relyingParty: string;
}

/** All that an authenticator and its browser state. A test overrides what it wants to be false. */
export interface Statement extends Ceremony {
  type: string;
  /** Further fields of the client data, such as `crossOrigin`. */
  clientData: object;
  userPresent: boolean;
  userVerified: boolean;
  backupEligible: boolean;
  backupState: boolean;
  counter: number;
  /** The bytes of the extensions of the authenticator data. */
  extensions: Uint8Array | null;
  /** The keys that sign; those of another authenticator make a forged answer. */
  signer: KeyPair;
}

export interface EnrolmentStatement extends Statement {
  /** The public key as stated, which a test may replace by any bytes. */
  publicKey: Uint8Array;
  format: string;
  /** Null gives what the format asks for: nothing, or a signature by the key itself. */
  attestation: Map<Cbor, Cbor> | null;
  /** Whether a maker's certificate attests, in the format `packed`, in place of the key itself. */
  certified: boolean;
}

export interface EnrolmentAnswer {
  id: string;
  rawId: string;
  type: string;
  response: { clientDataJSON: string; attestationObject: string; transports: string[] };
  clientExtensionResults: object;
}

export interface SignInAnswer {
  id: string;
  rawId: string;
  type: string;
  response: { clientDataJSON: string; authenticatorData: string; signature: string };
  clientExtensionResults: object;
}

export interface Authenticator {
  /** The credential id in base64url without padding. */
  id: string;
  /** The model it states, as 32 hexadecimal digits in five groups. */
  model: string;
  transports: string[];
  keys: KeyPair;
  enrol: (ceremony: Ceremony, changes?: Partial<EnrolmentStatement>) => EnrolmentAnswer;
  /** Counts up by one at each call, unless it was made to report 0 for ever. */
  signIn: (ceremony: Ceremony, changes?: Partial<Statement>) => SignInAnswer;
}

export interface Make {
  algorithm?: Algorithm;
  /** A passkey that is synced between devices: it states both backup flags and counts nothing. */
  synced?: boolean;
  /** The counter at enrolment. */
  counter?: number;
  /** The length of the credential id in bytes. */
  idLength?: number;
}

/** An authenticator with one credential, as a device and its browser together answer a page. */
export function softwareAuthenticator(make: Make = {}): Authenticator {
  const { algorithm = 'ES256', synced = false, idLength = 32 } = make;
  const keys = keyPair(algorithm);
  const rawId = randomBytes(idLength);
  const id = rawId.toString('base64url');
  const model = randomBytes(16);
  const transports = synced ? ['hybrid', 'internal'] : ['usb'];
  let counter = synced ? 0 : (make.counter ?? 1);

  const honest = (ceremony: Ceremony, type: string): Statement => ({
    ...ceremony,
    type,
    clientData: { crossOrigin: false },
    userPresent: true,
    userVerified: true,
    backupEligible: synced,
    backupState: synced,
    counter,
    extensions: null,
    signer: keys,
  });

  return {
    id,
    model: model.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'),
    transports,
    keys,
    enrol(ceremony, changes) {
      const stated: EnrolmentStatement = {
        ...honest(ceremony, 'webauthn.create'),
        publicKey: keys.publicKey,
        format: 'none',
        attestation: null,
        certified: false,
        ...changes,
      };
      const clientData = clientDataOf(stated);
      const length = Buffer.alloc(2);
      length.writeUInt16BE(rawId.length);
      const data = Buffer.concat([
        dataOf(stated, attested),
        model,
        length,
        rawId,
        stated.publicKey,
        tail(stated),
      ]);
      const attester = stated.certified ? keyPair('ES256') : stated.signer;
      const attestation =
        stated.attestation ??
        new Map<Cbor, Cbor>(
          stated.format === 'none'
            ? []
            : [
                ['alg', attester.algorithm],
                ['sig', attester.sign(signed(data, clientData))],
                ...(stated.certified
                  ? [['x5c', [certificate(attester.spki)]] as [Cbor, Cbor]]
                  : []),
              ],
        );
      const object = new Map<Cbor, Cbor>([
        ['fmt', stated.format],
        ['attStmt', attestation],
        ['authData', data],
      ]);
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: {
          clientDataJSON: clientData.toString('base64url'),
          attestationObject: cbor(object).toString('base64url'),
          transports,
        },
        clientExtensionResults: {},
      };
    },
    signIn(ceremony, changes) {
      if (!synced) counter += 1;
      const stated = { ...honest(ceremony, 'webauthn.get'), ...changes };
      const clientData = clientDataOf(stated);
      const data = Buffer.concat([dataOf(stated, 0), tail(stated)]);
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: {
          clientDataJSON: clientData.toString('base64url'),
          authenticatorData: data.toString('base64url'),
          signature: stated.signer.sign(signed(data, clientData)).toString('base64url'),
        },
        clientExtensionResults: {},
      };
    },
  };
}

/** The flag of authenticator data that holds a new credential. */
const attested = 0x40;

const tail = ({ extensions }: Statement): Uint8Array => extensions ?? new Uint8Array();

const clientDataOf = ({ type, challenge, origin, clientData }: Statement): Buffer =>
  Buffer.from(JSON.stringify({ type, challenge, origin, ...clientData }));

/** The first 37 bytes of authenticator data: the hash of the host, the flags, the counter. */
function dataOf(stated: Statement, moreFlags: number): Buffer {
  const flags =
    (stated.userPresent ? 0x01 : 0) |
    (stated.userVerified ? 0x04 : 0) |
    (stated.backupEligible ? 0x08 : 0) |
    (stated.backupState ? 0x10 : 0) |
    (stated.extensions ? 0x80 : 0) |
    moreFlags;
  const rest = Buffer.alloc(5);
  rest.writeUInt8(flags);
  rest.writeUInt32BE(stated.counter, 1);
  return Buffer.concat([sha256(Buffer.from(stated.relyingParty)), rest]);
}

const signed = (data: Buffer, clientData: Buffer): Buffer =>
  Buffer.concat([data, sha256(clientData)]);

const sha256 = (data: Buffer): Buffer => createHash('sha256').update(data).digest();
