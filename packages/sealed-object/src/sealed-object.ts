import { createCipheriv, createDecipheriv, randomBytes, type KeyObject } from 'node:crypto';
import { SealedObjectError } from './error.ts';
import { keyOf, wipe } from './key.ts';

/** What a sealed object is of. It opens as that and as nothing else. Each is a uuid. */
export interface Binding {
  firm: string;
  /** Null for an object that belongs to no single practice. */
  practice: string | null;
  objectToken: string;
}

/** The clear bytes of every segment but the last, which holds the rest. */
export const segmentSize = 1_048_576;
/** The most clear bytes of an object: 200 MB. */
export const longestObject = 209_715_200;

/** The first byte of a sealed object, and of what every tag vouches for. */
const format = 1;
const prefixLength = 7;
const headerLength = 5 + prefixLength;
const tagLength = 16;

function uuidBytes(value: unknown): Uint8Array {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new SealedObjectError('bad_binding');
  }
  return Buffer.from(value.replaceAll('-', ''), 'hex');
}

/** What every tag vouches for besides its bytes and their place in the object. */
const boundBytes = ({ firm, practice, objectToken }: Binding): Uint8Array =>
  Buffer.concat([
    Uint8Array.of(format),
    uuidBytes(firm),
    uuidBytes(objectToken),
    practice === null ? new Uint8Array(16) : uuidBytes(practice),
  ]);

/** Which segment it is, and whether it is the last: in the nonce, and vouched for by the tag. */
function placeBytes(number: number, isLast: boolean): Uint8Array {
  const place = Buffer.alloc(5);
  place.writeUInt32BE(number);
  place[4] = isLast ? 1 : 0;
  return place;
}

function headerOf(prefix: Uint8Array): Buffer {
  const start = Buffer.alloc(5);
  start[0] = format;
  start.writeUInt32BE(segmentSize, 1);
  return Buffer.concat([start, prefix]);
}

interface Piece {
  /** Holds until the next piece is asked for. */
  bytes: Uint8Array;
  isLast: boolean;
}

/**
 * The source in pieces: the first of one size, the others of another, and the last with what
 * is left, which is nothing only when the source is empty. Whether a piece is the last is
 * known by reading on, so nothing that is read says it.
 */
async function* pieces(
  source: AsyncIterable<Uint8Array>,
  first: number,
  others: number,
): AsyncGenerator<Piece> {
  let piece = new Uint8Array(first);
  let filled = 0;
  for await (const chunk of source) {
    let at = 0;
    while (at < chunk.length) {
      if (filled === piece.length) {
        yield { bytes: piece, isLast: false };
        if (piece.length !== others) piece = new Uint8Array(others);
        filled = 0;
      }
      const taken = chunk.subarray(at, at + piece.length - filled);
      piece.set(taken, filled);
      filled += taken.length;
      at += taken.length;
    }
  }
  yield { bytes: piece.subarray(0, filled), isLast: true };
}

/** The source, refused at the byte that makes it too long. */
async function* limited(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let length = 0;
  for await (const chunk of source) {
    length += chunk.length;
    if (length > longestObject) throw new SealedObjectError('too_large');
    yield chunk;
  }
}

async function* sealing(
  key: Uint8Array | KeyObject,
  bound: Uint8Array,
  source: AsyncIterable<Uint8Array>,
  prefix: Uint8Array,
): AsyncGenerator<Uint8Array> {
  try {
    yield headerOf(prefix);
    let number = 0;
    for await (const { bytes, isLast } of pieces(limited(source), segmentSize, segmentSize)) {
      const place = placeBytes(number, isLast);
      const cipher = createCipheriv('aes-256-gcm', key, Buffer.concat([prefix, place]), {
        authTagLength: tagLength,
      });
      cipher.setAAD(Buffer.concat([bound, place]));
      const sealed = [cipher.update(bytes), cipher.final()];
      yield Buffer.concat([...sealed, cipher.getAuthTag()]);
      number += 1;
    }
  } finally {
    wipe(key);
  }
}

/** The clear bytes of one segment, all of them vouched for. */
function opened(
  key: Uint8Array | KeyObject,
  bound: Uint8Array,
  prefix: Uint8Array,
  number: number,
  { bytes, isLast }: Piece,
): Uint8Array {
  if (bytes.length < tagLength) throw new SealedObjectError('integrity');
  const place = placeBytes(number, isLast);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.concat([prefix, place]), {
    authTagLength: tagLength,
  });
  decipher.setAAD(Buffer.concat([bound, place]));
  decipher.setAuthTag(bytes.subarray(-tagLength));
  const clear = decipher.update(bytes.subarray(0, -tagLength));
  try {
    decipher.final();
  } catch {
    // Not which of the key, the binding, the place and the bytes was wrong.
    throw new SealedObjectError('integrity');
  }
  return clear;
}

async function* unsealing(
  key: Uint8Array | KeyObject,
  bound: Uint8Array,
  sealed: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  try {
    let prefix: Uint8Array | null = null;
    let number = 0;
    for await (const piece of pieces(sealed, headerLength, segmentSize + tagLength)) {
      if (prefix === null) {
        prefix = Uint8Array.from(piece.bytes.subarray(-prefixLength));
        if (!headerOf(prefix).equals(piece.bytes)) throw new SealedObjectError('bad_format');
        // A header with nothing after it has lost its segments.
        if (piece.isLast) throw new SealedObjectError('integrity');
      } else {
        yield opened(key, bound, prefix, number, piece);
        number += 1;
      }
    }
  } finally {
    wipe(key);
  }
}

/** `seal` with a given nonce prefix, for the vectors. The package does not give it out. */
export function sealWith(
  key: Uint8Array | KeyObject,
  binding: Binding,
  source: AsyncIterable<Uint8Array>,
  prefix: Uint8Array,
): AsyncIterable<Uint8Array> {
  const bound = boundBytes(binding);
  return sealing(keyOf(key), bound, source, prefix);
}

/**
 * The bytes to store for this object: a header, then each segment with its tag. The key is
 * the object's own and seals nothing else. A key given as bytes is copied at the call, and
 * the copy is overwritten when the reading of the answer ends, so an answer is to be read.
 */
export const seal = (
  key: Uint8Array | KeyObject,
  binding: Binding,
  source: AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> => sealWith(key, binding, source, randomBytes(prefixLength));

/**
 * The clear bytes that were sealed for this object. A segment is given out once its tag is
 * verified; whether the object is whole is known at the end alone, so what was read is not
 * to be relied on before. The key is held as in `seal`.
 */
export function unseal(
  key: Uint8Array | KeyObject,
  binding: Binding,
  sealed: AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  const bound = boundBytes(binding);
  return unsealing(keyOf(key), bound, sealed);
}
