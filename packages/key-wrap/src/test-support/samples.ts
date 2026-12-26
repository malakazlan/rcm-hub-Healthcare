import assert from 'node:assert/strict';
import { createCipheriv, hkdfSync } from 'node:crypto';
import {
  KeyWrapError,
  type About,
  type Kind,
  type KeyWrapErrorReason,
  type Level,
} from '../index.ts';

export const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
export const firm = uuid('0a');
export const practice = uuid('0b');
export const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));
export const reference = utf8('INVENTED-KEY-0001');

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
export const unhex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'hex'));

/** An invented key: 32 bytes that count up from this one. */
export const counting = (from: number): Uint8Array =>
  Uint8Array.from({ length: 32 }, (_, index) => from + index);

/** The numbers of the format, written here a second time. */
export const kindBytes: Readonly<Record<Kind, number>> = {
  platform: 1,
  firm: 2,
  practice: 3,
  data: 4,
  hash: 5,
  platform_hash: 6,
  object: 7,
  secret: 8,
  audit_master: 9,
};
export const levelBytes: Readonly<Record<Level, number>> = {
  root: 1,
  platform: 2,
  firm: 3,
  practice: 4,
};
export const kinds = Object.keys(kindBytes) as Kind[];
export const levels = Object.keys(levelBytes) as Level[];

export const headerByHand = (kind: Kind, level: Level, version: number): Uint8Array =>
  Uint8Array.of(1, kindBytes[kind], levelBytes[level], version >> 8, version & 0xff);

const counted = (bytes: Uint8Array): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};
const uuidBytes = (value?: string): Uint8Array => unhex((value ?? '').replaceAll('-', ''));

/** What the format binds, written from the format and not from the package. */
export const boundByHand = (header: Uint8Array, about: About): Uint8Array =>
  Buffer.concat([
    counted(utf8('rcm key wrap 1')),
    counted(header),
    counted(uuidBytes(about.firm)),
    counted(uuidBytes(about.practice)),
    counted(about.reference),
  ]);

/** A wrapped key made from the format and not by the package, for any header and any key. */
export function sealedByHand(
  wrappingKey: Uint8Array,
  header: Uint8Array,
  about: About,
  key: Uint8Array,
  salt: Uint8Array = counting(64).subarray(0, 16),
  nonce: Uint8Array = counting(80).subarray(0, 12),
): Uint8Array {
  const subKey = new Uint8Array(hkdfSync('sha256', wrappingKey, salt, 'rcm key wrap 1', 32));
  const cipher = createCipheriv('aes-256-gcm', subKey, nonce);
  cipher.setAAD(boundByHand(header, about));
  const sealed = Buffer.concat([cipher.update(key), cipher.final()]);
  return Uint8Array.from(Buffer.concat([header, salt, nonce, sealed, cipher.getAuthTag()]));
}

export function thrownBy(act: () => unknown): unknown {
  try {
    act();
  } catch (error) {
    return error;
  }
  return assert.fail('nothing was thrown');
}

/** The act ends in the error with this reason. */
export function refusedAs(reason: KeyWrapErrorReason, act: () => unknown, what?: string): void {
  const error = thrownBy(act);
  assert.ok(error instanceof KeyWrapError, what);
  assert.equal(error.reason, reason, what);
}

/** The act ends in a `TypeError` of the package with this message. */
export function refusedWith(message: string, act: () => unknown): void {
  const error = thrownBy(act);
  assert.ok(error instanceof TypeError);
  assert.equal(error.message, message);
  assert.equal(error.cause, undefined);
}
