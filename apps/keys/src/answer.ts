import type { Response, Versions } from './service.ts';

type Part = string | boolean | Uint8Array | Versions;

const keyLength = 32;
const encodedLength = 44;
const letters = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/');
/** Stands in the text where a key comes. No other part of an answer holds a full stop. */
const blank = '.'.repeat(encodedLength);

/** Writes a key as base64 into the bytes. No text is made of it: one cannot be overwritten. */
function encode(key: Uint8Array, bytes: Buffer, start: number): void {
  if (key.length !== keyLength) throw new Error('a key is not of 32 bytes');
  let place = start;
  for (let index = 0; index < keyLength; index += 3) {
    const three = ((key[index] ?? 0) << 16) | ((key[index + 1] ?? 0) << 8) | (key[index + 2] ?? 0);
    for (const shift of [18, 12, 6, 0]) {
      bytes[place] = letters[(three >> shift) & 63] ?? 0;
      place += 1;
    }
  }
  // The last three of the key are two and nothing.
  bytes[place - 1] = 0x3d;
}

/**
 * The JSON text of an answer, as bytes of their own that whoever sends them overwrites, with
 * the name of the request that it answers when that has one. The keys of the answer are
 * overwritten here, whether this succeeds or not.
 */
export function bytesOf(answer: Response, id?: string): Buffer {
  /** In the order in which the text holds them. */
  const keys: Uint8Array[] = [];
  const blanked = (key: Uint8Array): string => {
    keys.push(key);
    return blank;
  };
  const drawn = (part: Part): unknown => {
    if (typeof part !== 'object') return part;
    if (part instanceof Uint8Array) return blanked(part);
    const versions = part.keys.map(({ version, key }) => ({ version, key: blanked(key) }));
    return { newest: part.newest, keys: versions };
  };
  const parts = Object.entries<Part>(answer).map(([name, part]) => [name, drawn(part)] as const);
  const text = JSON.stringify({ ...Object.fromEntries(parts), id });
  const bytes = Buffer.alloc(Buffer.byteLength(text), text);
  try {
    let from = 0;
    for (const key of keys) {
      const place = bytes.indexOf(blank, from);
      encode(key, bytes, place);
      from = place + encodedLength;
    }
    return bytes;
  } catch (error) {
    bytes.fill(0);
    throw error;
  } finally {
    for (const key of keys) key.fill(0);
  }
}
