import { createPublicKey } from 'node:crypto';
import { cose } from '@simplewebauthn/server/helpers';

const { COSEALG, COSECRV, COSEKEYS, COSEKTY } = cose;

/** The three that WebAuthn asks of a site that wants everyone to be able to enrol. */
export const algorithms: readonly number[] = [COSEALG.EdDSA, COSEALG.ES256, COSEALG.RS256];

/** The longest key that `isSoundKey` lets through: RSA of 4,096 bits with an exponent of 64. */
export const longestKey = 533;

/** Where a key names its algorithm. */
export const algorithmLabel: number = COSEKEYS.alg;

type Key = ReadonlyMap<unknown, unknown>;

/**
 * Whether a decoded COSE key holds exactly what its algorithm asks for, and is none that
 * anyone could sign for. The library looks at a key at the first sign-in, and then at less.
 */
export function isSoundKey(stated: unknown): stated is Key {
  if (!(stated instanceof Map)) return false;
  const key = stated as Key;
  switch (key.get(algorithmLabel)) {
    case COSEALG.ES256:
      return isSoundCurveKey(key);
    case COSEALG.EdDSA:
      return isSoundEdwardsKey(key);
    case COSEALG.RS256:
      return isSoundRsaKey(key);
    default:
      return false;
  }
}

/** The kind and the algorithm, the named parts, and no other label. */
const holdsOnly = (key: Key, kind: number, parts: number[]): boolean =>
  key.get(COSEKEYS.kty) === kind &&
  key.size === parts.length + 2 &&
  parts.every((label) => key.has(label));

const isBytes = (value: unknown, length: number): value is Uint8Array =>
  value instanceof Uint8Array && value.length === length;

function isSoundCurveKey(key: Key): boolean {
  const [x, y] = [key.get(COSEKEYS.x), key.get(COSEKEYS.y)];
  return (
    holdsOnly(key, COSEKTY.EC2, [COSEKEYS.crv, COSEKEYS.x, COSEKEYS.y]) &&
    key.get(COSEKEYS.crv) === COSECRV.P256 &&
    isBytes(x, 32) &&
    isBytes(y, 32) &&
    isOnCurve(x, y)
  );
}

function isOnCurve(x: Uint8Array, y: Uint8Array): boolean {
  const text = (part: Uint8Array): string => Buffer.from(part).toString('base64url');
  try {
    createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: text(x), y: text(y) } });
    return true;
  } catch {
    return false;
  }
}

function isSoundEdwardsKey(key: Key): boolean {
  const point = key.get(COSEKEYS.x);
  return (
    holdsOnly(key, COSEKTY.OKP, [COSEKEYS.crv, COSEKEYS.x]) &&
    key.get(COSEKEYS.crv) === COSECRV.ED25519 &&
    isBytes(point, 32) &&
    !isOfSmallOrder(point)
  );
}

/** The prime of the field of Ed25519. */
const prime = 2n ** 255n - 19n;
/** The y of the two points of order 8 above the axis; those below it have its negative. */
const eighth = 0x05fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826n;
/** The y of every point of order 1, 4, 2 and 8. The x decides only the sign. */
const smallOrder = new Set([1n, 0n, prime - 1n, eighth, prime - eighth]);

/** For such a point one signature fits every message, or one in a few. */
function isOfSmallOrder(point: Uint8Array): boolean {
  const y = BigInt(`0x${Buffer.from(point).reverse().toString('hex')}`) & (2n ** 255n - 1n);
  // A y from the prime upwards is another writing of a smaller one; no key generator makes it.
  return y >= prime || smallOrder.has(y);
}

function isSoundRsaKey(key: Key): boolean {
  const [modulus, exponent] = [key.get(COSEKEYS.n), key.get(COSEKEYS.e)];
  return (
    holdsOnly(key, COSEKTY.RSA, [COSEKEYS.n, COSEKEYS.e]) &&
    modulus instanceof Uint8Array &&
    modulus.length >= 256 &&
    modulus.length <= 512 &&
    (modulus[0] ?? 0) >= 0x80 &&
    exponent instanceof Uint8Array &&
    isSoundExponent(exponent)
  );
}

/** With 1 a signature is the message itself, and with a small one it can be made up. */
function isSoundExponent(exponent: Uint8Array): boolean {
  if (exponent.length === 0 || exponent.length > 8 || exponent[0] === 0) return false;
  const value = BigInt(`0x${Buffer.from(exponent).toString('hex')}`);
  return value >= 65_537n && value % 2n === 1n;
}
