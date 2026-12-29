import { createSecretKey, type KeyObject } from 'node:crypto';
import { defect } from './no-answer.ts';

const keyLength = 32;
const encodedLength = 44;
const letters = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/');
const noLetter = 255;
const values = new Uint8Array(256).fill(noLetter);
for (const [value, letter] of letters.entries()) values[letter] = value;

const byteOf = (sign: string): number => sign.charCodeAt(0);
const memberName = Buffer.from('"key"');

/** The key that these letters are, or nothing. No text is made of it: one stays in memory. */
function decoded(encoded: Uint8Array): KeyObject | undefined {
  const key = Buffer.alloc(keyLength);
  try {
    let [bits, count, place] = [0, 0, 0];
    for (const letter of encoded.subarray(0, encodedLength - 1)) {
      const value = values[letter] ?? noLetter;
      if (value === noLetter) return undefined;
      bits = ((bits << 6) | value) & 0xfff;
      count += 6;
      if (count < 8) continue;
      count -= 8;
      key[place] = bits >> count;
      place += 1;
    }
    // 43 letters are 32 bytes and two bits, which are nought.
    const isWhole = (bits & 3) === 0 && encoded[encodedLength - 1] === byteOf('=');
    return isWhole ? createSecretKey(key) : undefined;
  } finally {
    key.fill(0);
  }
}

/** Stands in the text where a key was, and says which. It is no base64. */
const markOf = (index: number): string => String(index).padStart(encodedLength, '.');

/**
 * Takes the value of every member named `key` out of the JSON bytes and overwrites it there.
 * The rest can be read as text then. It is stricter than JSON: the door writes no space and no
 * escape, by which a key could be passed over.
 */
export function takeKeys(body: Buffer): (value: unknown) => KeyObject | undefined {
  const keys = new Map<unknown, KeyObject>();
  if (body.includes(byteOf('\\'))) throw defect('body');
  for (let at = body.indexOf(memberName); at !== -1; at = body.indexOf(memberName, at)) {
    const start = at + memberName.length + 2;
    const end = start + encodedLength;
    const isText = body[start - 2] === byteOf(':') && body[start - 1] === byteOf('"');
    if (!isText || body[end] !== byteOf('"')) throw defect('body');
    const encoded = body.subarray(start, end);
    const key = decoded(encoded);
    if (key === undefined) throw defect('body');
    const mark = markOf(keys.size);
    encoded.set(Buffer.from(mark));
    keys.set(mark, key);
    at = end;
  }
  return (value) => keys.get(value);
}
