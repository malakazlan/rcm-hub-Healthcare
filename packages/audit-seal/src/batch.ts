import { createHash, createHmac, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { fitsIn64Bits, int32, int64, integerBytes, refuse, uuidBytes, uuidText } from './values.ts';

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

/** What a header says. Every hash and seal is of 32 bytes. */
export interface Header {
  scope: Scope;
  first: bigint;
  last: bigint;
  count: number;
  keyVersion: number;
  /** 32 bytes of nought for the first batch of a scope. */
  previousSeal: Uint8Array;
  digest: Uint8Array;
  seal: Uint8Array;
}

/** Version 1 of the seal and of the header. Every change to what follows is another version. */
const version = 1;
const firmScope = 1;
const platformScope = 2;
/** The length of a header, by the byte of its scope. */
const headerLengths = new Map([
  [firmScope, 138],
  [platformScope, 122],
]);

/** The bytes that the seal and the digest of a batch cover. */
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

/**
 * SHA-256 over what the seal covers. Whoever holds the events and the public key computes
 * it and compares it with the digest in the signed header: it takes no chain key.
 */
export const digestOf = (batch: Batch): Uint8Array =>
  createHash('sha256').update(sealInput(batch)).digest();

/** What is signed. The digest comes from the batch itself, never from the caller. */
export function headerOf(batch: Batch, keyVersion: number, seal: Uint8Array): Uint8Array {
  if (keyVersion < 0) refuse('key version', 'below nought');
  return Buffer.concat([
    Uint8Array.of(version),
    scopeBytes(batch.scope),
    numberBytes(batch),
    integerBytes(keyVersion, 'key version'),
    previousBytes(batch),
    digestOf(batch),
    of32Bytes(seal, 'seal'),
  ]);
}

/** The fields of a header. It says nothing of who signed it: `verifyHeader` does. */
export function readHeader(header: Uint8Array): Header {
  if (!isHeader(header)) refuse('header', 'not a header of this version');
  // A copy, so that what is read does not change with the header.
  const bytes = Uint8Array.from(header);
  const view = new DataView(bytes.buffer);
  const isOfFirm = bytes[1] === firmScope;
  const at = isOfFirm ? 18 : 2;
  const fields = {
    first: view.getBigInt64(at),
    last: view.getBigInt64(at + 8),
    count: view.getInt32(at + 16),
    keyVersion: view.getInt32(at + 20),
  };
  if (!areOfOneBatch(fields.first, fields.last, fields.count) || fields.keyVersion < 0) {
    refuse('header', 'numbers that do not fit');
  }
  const [previousSeal, digest, seal] = [24, 56, 88].map((from) =>
    bytes.slice(at + from, at + from + 32),
  ) as [Uint8Array, Uint8Array, Uint8Array];
  const scope = isOfFirm ? { firm: uuidText(bytes.subarray(2, 18)) } : 'platform';
  return { scope, ...fields, previousSeal, digest, seal };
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

const isHeader = (header: unknown): header is Uint8Array =>
  header instanceof Uint8Array &&
  header[0] === version &&
  header.length === headerLengths.get(header[1] ?? 0);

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
  if (count !== hashes.length || count === 0) refuse('count', 'not the number of hashes, or none');
  if (
    typeof first !== 'bigint' ||
    typeof last !== 'bigint' ||
    !fitsIn64Bits(last) ||
    !areOfOneBatch(first, last, count)
  ) {
    refuse('sequence numbers', 'not those of this many events');
  }
  return Buffer.concat([int64(first), int64(last), int32(count)]);
}

const areOfOneBatch = (first: bigint, last: bigint, count: number): boolean =>
  first >= 0n && count > 0 && last - first + 1n === BigInt(count);

/** The seal before this one: 32 bytes of nought where there is none. */
const previousBytes = ({ previousSeal }: Batch): Uint8Array =>
  previousSeal === null ? new Uint8Array(32) : of32Bytes(previousSeal, 'previous seal');

function of32Bytes(value: unknown, place: string): Uint8Array {
  return value instanceof Uint8Array && value.length === 32 ? value : refuse(place, 'not 32 bytes');
}
