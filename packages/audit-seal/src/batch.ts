import { createHmac, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { fitsIn64Bits, int32, int64, integerBytes, refuse, uuidBytes } from './values.ts';

/** One chain: that of a firm, or that of the platform. */
export type Scope = { readonly firm: string } | 'platform';

export interface Batch {
  scope: Scope;
  /** The sequence numbers of its first and its last event. */
  first: bigint;
  last: bigint;
  count: number;
  /** The hash of each event, in the order of the sequence. */
  hashes: readonly Uint8Array[];
  /** The seal of the batch before it; `null` for the first of a scope. */
  previousSeal: Uint8Array | null;
}

/** Version 1 of the seal and of the header. Every change to what follows is another version. */
const version = 1;
const firmScope = 1;
const platformScope = 2;
/** The length of a header, by the byte of its scope. */
const headerLengths = new Map([
  [firmScope, 106],
  [platformScope, 90],
]);

/** The bytes that the seal of a batch covers. */
export const sealInput = (batch: Batch): Uint8Array =>
  Buffer.concat([
    Uint8Array.of(version),
    scopeBytes(batch.scope),
    numberBytes(batch),
    ...batch.hashes.map((hash) => of32Bytes(hash, 'hash')),
    previousBytes(batch),
  ]);

/** The seal of a batch: HMAC-SHA-256 with the chain key, which the sealer alone holds. */
export const sealOf = (chainKey: Uint8Array, batch: Batch): Uint8Array =>
  createHmac('sha256', of32Bytes(chainKey, 'chain key')).update(sealInput(batch)).digest();

/** What is signed: all that names the batch, the version of the chain key, and the seal. */
export function headerOf(batch: Batch, keyVersion: number, seal: Uint8Array): Uint8Array {
  for (const hash of batch.hashes) of32Bytes(hash, 'hash');
  if (keyVersion < 0) refuse('key version', 'below nought');
  return Buffer.concat([
    Uint8Array.of(version),
    scopeBytes(batch.scope),
    numberBytes(batch),
    integerBytes(keyVersion, 'key version'),
    previousBytes(batch),
    of32Bytes(seal, 'seal'),
  ]);
}

/** The Ed25519 signature over a header. The signing key signs nothing else. */
export function signHeader(privateKey: KeyObject, header: Uint8Array): Uint8Array {
  if (!isEd25519(privateKey, 'private')) refuse('signing key', 'not a private key of Ed25519');
  if (!isHeader(header)) refuse('header', 'not a header of this version');
  return sign(null, header, privateKey);
}

/**
 * Whether the signature over the header was made with the signing key of this public key,
 * given as such or as its 32 bytes. What has a wrong form is not signed: `false`.
 */
export function verifyHeader(
  publicKey: KeyObject | Uint8Array,
  header: Uint8Array,
  signature: Uint8Array,
): boolean {
  try {
    const key = publicKey instanceof Uint8Array ? publicKeyOf(publicKey) : publicKey;
    return isEd25519(key, 'public') && isHeader(header) && verify(null, header, key, signature);
  } catch {
    return false;
  }
}

const isEd25519 = (key: KeyObject, type: 'public' | 'private'): boolean =>
  key.type === type && key.asymmetricKeyType === 'ed25519';

const isHeader = (header: Uint8Array): boolean =>
  header[0] === version && header.length === headerLengths.get(header[1] ?? 0);

const publicKeyOf = (bytes: Uint8Array): KeyObject =>
  createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(bytes).toString('base64url') },
    format: 'jwk',
  });

function scopeBytes(scope: Scope): Uint8Array {
  if (scope === 'platform') return Uint8Array.of(platformScope);
  return Buffer.concat([Uint8Array.of(firmScope), uuidBytes(scope.firm, 'scope')]);
}

/** The first and the last sequence number and the count, which have to say the same. */
function numberBytes({ first, last, count, hashes }: Batch): Uint8Array {
  if (count === 0 || count !== hashes.length) refuse('count', 'not the number of hashes, or none');
  if (
    typeof first !== 'bigint' ||
    typeof last !== 'bigint' ||
    first < 0n ||
    !fitsIn64Bits(last) ||
    last - first + 1n !== BigInt(count)
  ) {
    refuse('sequence numbers', 'not those of this many events');
  }
  return Buffer.concat([int64(first), int64(last), int32(count)]);
}

/** The seal before this one: 32 bytes of nought where there is none. */
const previousBytes = ({ previousSeal }: Batch): Uint8Array =>
  previousSeal === null ? new Uint8Array(32) : of32Bytes(previousSeal, 'previous seal');

function of32Bytes(value: unknown, place: string): Uint8Array {
  return value instanceof Uint8Array && value.length === 32 ? value : refuse(place, 'not 32 bytes');
}
