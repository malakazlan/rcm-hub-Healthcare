import { limits, type RefusalReason } from '@rcm/file-child-contract';
import { crc32, createInflateRaw } from 'node:zlib';
import { intact, Refusal } from './refusal.ts';

/** An entry of an archive as its directory describes it. Nothing here was unpacked yet. */
export interface Packed {
  name: string;
  nameBytes: Buffer;
  flags: number;
  method: number;
  crc: number;
  packedSize: number;
  size: number;
  /** Where its local header stands. */
  offset: number;
}

/** An entry whose data was found where the directory says. */
export interface Found extends Packed {
  data: Buffer;
  /** Where the data stands in the archive. */
  start: number;
}

export interface Totals {
  expanded: number;
  ratio: number;
  overExpanded: RefusalReason;
  overRatio: RefusalReason;
}

const endRecord = 0x06054b50;
const largeEndRecord = 0x06064b50;
const largeEndLocator = 0x07064b50;
const directoryRecord = 0x02014b50;
const localRecord = 0x04034b50;

const endBytes = 22;
const largeEndBytes = 56;
const locatorBytes = 20;
const recordBytes = 46;
const localBytes = 30;

/** What a field of 32 bits holds when its value stands in a field of 64 bits. */
const elsewhere = 0xffffffff;
const largeFields = 1;
const strongEncryption = 0x17;

const encrypted = 0x1;
const sizesFollow = 0x8;

const stored = 0;
const deflated = 8;

const large = (bytes: Buffer, at: number): number => Number(bytes.readBigUInt64LE(at));

/** Reads the whole directory and tests each entry, so that nothing is written before. */
export function readDirectory(bytes: Buffer): { entries: Packed[]; start: number } {
  const { count, start, size, end } = findDirectory(bytes);
  if (count > limits.archiveEntries) throw new Refusal('over_archive_entries');
  // Nothing stands between the directory and its end, so that no other reader finds another.
  intact(start + size === end);
  const entries: Packed[] = [];
  let at = start;
  for (let read = 0; read < count; read += 1) {
    intact(at + recordBytes <= end && bytes.readUInt32LE(at) === directoryRecord);
    const nameEnd = at + recordBytes + bytes.readUInt16LE(at + 28);
    const extraEnd = nameEnd + bytes.readUInt16LE(at + 30);
    const next = extraEnd + bytes.readUInt16LE(at + 32);
    intact(next <= end);
    const nameBytes = bytes.subarray(at + recordBytes, nameEnd);
    const extra = readExtra(bytes.subarray(nameEnd, extraEnd));
    const [entrySize, packedSize, offset] = largeValues(extra.get(largeFields), [
      bytes.readUInt32LE(at + 24),
      bytes.readUInt32LE(at + 20),
      bytes.readUInt32LE(at + 42),
    ]);
    const entry: Packed = {
      name: nameOf(nameBytes),
      nameBytes,
      flags: bytes.readUInt16LE(at + 8),
      method: bytes.readUInt16LE(at + 10),
      crc: bytes.readUInt32LE(at + 16),
      packedSize,
      size: entrySize,
      offset,
    };
    testEntry(entry, bytes.readUInt32LE(at + 38) >>> 16, extra);
    entries.push(entry);
    at = next;
  }
  intact(at === end && entries.some((entry) => !isDirectory(entry)));
  return { entries, start };
}

/** Holds what the entries claim to the limits, before any of them is unpacked. */
export function testTotals(entries: Packed[], totals: Totals): void {
  const sum = (sizes: number[]): number => sizes.reduce((all, size) => all + size, 0);
  const expanded = sum(entries.map(({ size }) => size));
  const packed = sum(entries.map(({ packedSize }) => packedSize));
  if (expanded > totals.expanded) throw new Refusal(totals.overExpanded);
  if (expanded > packed * totals.ratio) throw new Refusal(totals.overRatio);
}

/**
 * Finds the data of each entry and tests its local header against the directory. Two entries
 * never share a byte. What is left out are the directories, which hold no data.
 */
export function findData(bytes: Buffer, entries: Packed[], directory: number): Found[] {
  const found = entries.map((entry) => {
    const data = dataOf(bytes, entry);
    return { ...entry, data, start: data.byteOffset - bytes.byteOffset };
  });
  let free = 0;
  for (const { offset, data, start } of [...found].sort(
    (one, other) => one.offset - other.offset,
  )) {
    intact(offset >= free);
    free = start + data.length;
  }
  intact(free <= directory);
  return found.filter((entry) => !isDirectory(entry));
}

/** How the data of an entry is packed, once its directory and its header agreed on it. */
export const methodOf = ({ method }: Packed): 'stored' | 'deflate' =>
  method === stored ? 'stored' : 'deflate';

/** The data of an entry, in pieces, never more than it claims, and tested by its sum. */
export async function* unpack({
  data,
  method,
  size,
  crc,
}: Found): AsyncGenerator<Buffer, void, undefined> {
  let read = 0;
  let sum = 0;
  for await (const piece of method === stored ? [data] : inflated(data)) {
    read += piece.length;
    intact(read <= size);
    sum = crc32(piece, sum);
    yield piece;
  }
  intact(read === size && sum === crc);
}

async function* inflated(data: Buffer): AsyncGenerator<Buffer, void, undefined> {
  const inflate = createInflateRaw({ chunkSize: 65_536 });
  inflate.end(data);
  try {
    for await (const piece of inflate) yield piece as Buffer;
  } catch (error) {
    // Only what zlib says of the data is about the file.
    const code = (error as { code?: unknown }).code;
    throw typeof code === 'string' && code.startsWith('Z_') ? new Refusal('broken') : error;
  }
  intact(inflate.bytesWritten === data.length);
}

interface Directory {
  count: number;
  start: number;
  size: number;
  /** Where the record stands that ends the directory. */
  end: number;
}

function findDirectory(bytes: Buffer): Directory {
  let at = bytes.length - endBytes;
  const last = Math.max(0, at - 0xffff);
  // The comment may hold the same signature: the end is the one whose comment ends the file.
  while (at >= last && !isEnd(bytes, at)) at -= 1;
  intact(at >= last);
  const small = {
    count: bytes.readUInt16LE(at + 10),
    size: bytes.readUInt32LE(at + 12),
    start: bytes.readUInt32LE(at + 16),
  };
  // One file only: no number of a disk, and as many entries on it as there are.
  intact(bytes.readUInt32LE(at + 4) === 0 && bytes.readUInt16LE(at + 8) === small.count);

  const locator = at - locatorBytes;
  if (locator < 0 || bytes.readUInt32LE(locator) !== largeEndLocator) return { ...small, end: at };
  const end = large(bytes, locator + 8);
  intact(end + largeEndBytes <= locator && bytes.readUInt32LE(end) === largeEndRecord);
  const both = {
    count: large(bytes, end + 32),
    size: large(bytes, end + 40),
    start: large(bytes, end + 48),
  };
  intact(large(bytes, end + 24) === both.count && large(bytes, end + 4) + 12 === locator - end);
  intact(small.count === 0xffff || small.count === both.count);
  intact(small.size === elsewhere || small.size === both.size);
  intact(small.start === elsewhere || small.start === both.start);
  return { ...both, end };
}

const isEnd = (bytes: Buffer, at: number): boolean =>
  bytes.readUInt32LE(at) === endRecord &&
  at + endBytes + bytes.readUInt16LE(at + 20) === bytes.length;

/** The extra fields by their number. A few bytes at the end that are no field are padding. */
function readExtra(extra: Buffer): Map<number, Buffer> {
  const fields = new Map<number, Buffer>();
  let at = 0;
  while (at + 4 <= extra.length) {
    const next = at + 4 + extra.readUInt16LE(at + 2);
    intact(next <= extra.length);
    fields.set(extra.readUInt16LE(at), extra.subarray(at + 4, next));
    at = next;
  }
  return fields;
}

/** The values, each taken from the field of 64-bit values when it stands there. */
function largeValues<T extends number[]>(field: Buffer | undefined, values: T): T {
  let at = 0;
  return values.map((value) => {
    if (value !== elsewhere || field === undefined) return value;
    intact(at + 8 <= field.length);
    at += 8;
    return large(field, at - 8);
  }) as T;
}

/** Names of today are UTF-8. Of an older one, each byte is kept as a letter. */
function nameOf(bytes: Buffer): string {
  const name = bytes.toString('utf8');
  return Buffer.from(name).equals(bytes) ? name : bytes.toString('latin1');
}

const isDirectory = ({ name }: Packed): boolean => name.endsWith('/');

function testEntry(entry: Packed, mode: number, extra: Map<number, Buffer>): void {
  const { name, nameBytes, flags, size, packedSize } = entry;
  intact(nameBytes.length >= 1 && nameBytes.length <= limits.entryName);
  if ((mode & 0o170000) === 0o120000) throw new Refusal('archive_link');
  if (/^(?:[/\\]|[a-z]:)/i.test(name)) throw new Refusal('archive_absolute_path');
  if (name.includes('\0') || name.split(/[/\\]/).includes('..')) {
    throw new Refusal('archive_path_leaves');
  }
  if ((flags & encrypted) !== 0 || extra.has(strongEncryption)) {
    throw new Refusal('archive_encrypted');
  }
  intact(!isDirectory(entry) || (size === 0 && packedSize === 0));
}

function dataOf(bytes: Buffer, entry: Packed): Buffer {
  const { offset, nameBytes, method, flags, crc, packedSize, size } = entry;
  intact(offset + localBytes <= bytes.length && bytes.readUInt32LE(offset) === localRecord);
  const nameEnd = offset + localBytes + bytes.readUInt16LE(offset + 26);
  const start = nameEnd + bytes.readUInt16LE(offset + 28);
  intact(start + packedSize <= bytes.length);
  intact(bytes.subarray(offset + localBytes, nameEnd).equals(nameBytes));
  intact(bytes.readUInt16LE(offset + 6) === flags && bytes.readUInt16LE(offset + 8) === method);

  const local = largeValues(readExtra(bytes.subarray(nameEnd, start)).get(largeFields), [
    bytes.readUInt32LE(offset + 22),
    bytes.readUInt32LE(offset + 18),
  ]);
  const mayBeZero = (flags & sizesFollow) !== 0;
  const pairs = [
    [local[0], size],
    [local[1], packedSize],
    [bytes.readUInt32LE(offset + 14), crc],
  ];
  intact(pairs.every(([said, right]) => said === right || (mayBeZero && said === 0)));
  intact(method === deflated || (method === stored && size === packedSize));
  return bytes.subarray(start, start + packedSize);
}
