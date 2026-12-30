import { randomBytes } from 'node:crypto';

/** WebAuthn allows a credential id no more bytes. */
const longestId = 1023;

/** A challenge for one ceremony: 32 random bytes in base64url without padding. */
export const newChallenge = (): string => randomBytes(32).toString('base64url');

export const isChallenge = (value: unknown): value is string =>
  typeof value === 'string' && bytesOf(value)?.length === 32;

/** The one form of a credential id: base64url without padding. Null for what is no id. */
export function canonicalId(text: string): string | null {
  const [, id = ''] = /^([^=]*)={0,2}$/.exec(text) ?? [];
  const bytes = bytesOf(id);
  return bytes !== null && bytes.length > 0 && bytes.length <= longestId ? id : null;
}

/** An opaque value for a person: it leaves no room for an email address. */
export const isHandle = (text: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(text);

/** Whether two ids name the same passkey. What is no id names none. */
export function sameCredential(a: string, b: string): boolean {
  const id = canonicalId(a);
  return id !== null && id === canonicalId(b);
}

/** The bytes of a text that is written as base64url writes them, and of no other text. */
function bytesOf(text: string): Buffer | null {
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}
