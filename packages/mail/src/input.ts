import type { Mail } from './port.ts';

const identifierForm = /^[A-Za-z0-9_-]{22,64}$/;
/** Exactly one @, and no blank, line break or other character that ends a header. */
const addressForm = /^[^@\s\p{Cc}]+@[^@\s\p{Cc}]+$/u;
/** Without the characters that end a line, and the other control characters. */
const oneLine = /^[^\p{Cc}\p{Zl}\p{Zp}]*$/u;

const isText = (value: unknown, most: number): value is string =>
  typeof value === 'string' && value.length <= most;

export const isIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && identifierForm.test(value);

/** The error says which part is wrong, and never repeats it. */
export function checkedIdentifier(value: string): string {
  if (!isIdentifier(value)) throw new TypeError('not an identifier of a mail');
  return value;
}

/** The mail with its four parts and nothing else that the caller's object holds. */
export function checkedMail({ address, subject, text, identifier }: Mail): Mail {
  if (!isText(address, 254) || !addressForm.test(address)) throw new TypeError('not an address');
  if (!isText(subject, 200) || !oneLine.test(subject)) throw new TypeError('not a subject');
  if (!isText(text, 10_000)) throw new TypeError('not a text of a mail');
  return { address, subject, text, identifier: checkedIdentifier(identifier) };
}
