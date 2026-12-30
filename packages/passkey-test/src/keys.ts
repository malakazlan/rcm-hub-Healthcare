import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { cbor } from './cbor.ts';

export type Algorithm = 'ES256' | 'EdDSA' | 'RS256' | 'ES384';

export interface KeyPair {
  /** The public key as an authenticator states it: a COSE key (RFC 9052). */
  publicKey: Buffer;
  /** The number COSE gives the algorithm. */
  algorithm: number;
  sign: (data: Uint8Array) => Buffer;
  /** The public key as a certificate holds it. */
  spki: Buffer;
}

/** A new key pair, made at the call and held nowhere else. */
export function keyPair(algorithm: Algorithm): KeyPair {
  if (algorithm === 'EdDSA') {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const { x } = parts(publicKey);
    return pair(-8, null, privateKey, [
      [1, 1],
      [3, -8],
      [-1, 6],
      [-2, x()],
    ]);
  }
  if (algorithm === 'RS256') {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const { n, e } = parts(publicKey);
    return pair(-257, 'sha256', privateKey, [
      [1, 3],
      [3, -257],
      [-1, n()],
      [-2, e()],
    ]);
  }
  const wide = algorithm === 'ES384';
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: wide ? 'P-384' : 'P-256',
  });
  const { x, y } = parts(publicKey);
  const number = wide ? -35 : -7;
  const curve = wide ? 2 : 1;
  return pair(number, wide ? 'sha384' : 'sha256', privateKey, [
    [1, 2],
    [3, number],
    [-1, curve],
    [-2, x()],
    [-3, y()],
  ]);
}

function pair(
  algorithm: number,
  hash: string | null,
  privateKey: KeyObject,
  entries: [number, number | Buffer][],
): KeyPair {
  return {
    publicKey: cbor(new Map(entries)),
    algorithm,
    sign: (data) => sign(hash, data, privateKey),
    spki: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }),
  };
}

/** The numbers of a public key, each read when it is asked for. */
function parts(key: KeyObject): Record<'x' | 'y' | 'n' | 'e', () => Buffer> {
  const jwk = key.export({ format: 'jwk' });
  const part = (name: 'x' | 'y' | 'n' | 'e') => (): Buffer => {
    const text = jwk[name];
    if (text === undefined) throw new Error(`this kind of key has no ${name}`);
    return Buffer.from(text, 'base64url');
  };
  return { x: part('x'), y: part('y'), n: part('n'), e: part('e') };
}
