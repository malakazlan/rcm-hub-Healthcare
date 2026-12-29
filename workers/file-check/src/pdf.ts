import { limits } from '@rcm/file-child-contract';
import { inflateSync } from 'node:zlib';
import { intact, Refusal } from './refusal.ts';

const tailBytes = 2_048;
const maxDepth = 100;
/** No word that matters here is longer. */
const maxWord = 64;
const keysRead = new Set([
  ...['/Type', '/Parent', '/Count', '/Encrypt'],
  ...['/Length', '/Filter', '/DecodeParms'],
]);
/** The bytes of one object stream when it is unpacked, and of all of them together. */
const maxObjects = 16 * 1024 ** 2;
const maxAllObjects = 128 * 1024 ** 2;

/** A dictionary or an array that is open where the walk stands. */
interface Frame {
  isArray: boolean;
  isTrailer: boolean;
  /** The keys of `keysRead` that the dictionary holds, each with the words of its value. */
  entries: Map<string, string[]>;
  key: string | null;
  hasValue: boolean;
}

/** A stream that holds objects of the file. */
interface ObjectStream {
  at: number;
  filter: string;
  hasParameters: boolean;
  data: Buffer;
}

interface Outline {
  hasTrailer: boolean;
  isEncrypted: boolean;
  /** Where a root of the page tree stands and what it says; the last one that was found. */
  root: { at: number; count: number | null } | null;
  objectStreams: ObjectStream[];
}

/**
 * Tests the outline of a PDF and takes the number of its pages from its page tree. The streams
 * that hold objects are unpacked, within a bound, because the page tree may be in one; no other
 * is, and nothing in it runs. The full parse, and the count of the pages that can be drawn,
 * belong to the child that draws them.
 */
export function checkPdf(bytes: Buffer): { pages: number } {
  const tail = bytes.toString('latin1', Math.max(0, bytes.length - tailBytes));
  intact(tail.includes('%%EOF'));
  const start = /^startxref\s+(\d{1,15})\s/.exec(tail.slice(tail.lastIndexOf('startxref')))?.[1];
  intact(start !== undefined && Number(start) < bytes.length);

  const { hasTrailer, isEncrypted, root, objectStreams } = outline(bytes);
  // Said first: of a protected file the object streams cannot be read.
  if (isEncrypted) throw new Refusal('password_protected');
  let last = root;
  let room = maxAllObjects;
  for (const stream of objectStreams) {
    const objects = unpacked(stream, room);
    room -= objects.length;
    const packed = outline(objects).root;
    // A file that was changed has several roots, and the one written last counts.
    if (packed !== null && stream.at > (last?.at ?? -1)) {
      last = { at: stream.at, count: packed.count };
    }
  }
  const count = last?.count ?? 0;
  intact(hasTrailer && count >= 1);
  if (count > limits.pages) throw new Refusal('over_pages');
  return { pages: count };
}

/** The text of the objects, when they are packed in the one way that is read. */
function unpacked({ filter, hasParameters, data }: ObjectStream, room: number): Buffer {
  intact(!hasParameters && room > 0);
  if (filter === '') {
    intact(data.length <= Math.min(maxObjects, room));
    return data;
  }
  intact(filter === '/FlateDecode');
  try {
    return inflateSync(data, { maxOutputLength: Math.min(maxObjects, room) });
  } catch {
    // Damaged, or longer than the bound.
    throw new Refusal('broken');
  }
}

/** One pass over the words of the file, which reads no byte twice and steps over streams. */
function outline(bytes: Buffer): Outline {
  const found: Outline = { hasTrailer: false, isEncrypted: false, root: null, objectStreams: [] };
  const open: Frame[] = [];
  let before: Frame['entries'] = new Map();
  let trailerIsNext = false;
  let at = 0;

  while (at < bytes.length) {
    const byte = bytes[at] ?? 0;
    const isDouble = bytes[at + 1] === byte;
    if (byte === 0x25) at = endOfLine(bytes, at);
    else if (byte === 0x28) {
      value('');
      at = endOfString(bytes, at);
    } else if (byte === 0x3c && isDouble) {
      push(false);
      at += 2;
    } else if (byte === 0x3e && isDouble) {
      close(false);
      at += 2;
    } else if (byte === 0x3c) {
      value('');
      const end = bytes.indexOf(0x3e, at);
      intact(end !== -1);
      at = end + 1;
    } else if (byte === 0x5b) {
      push(true);
      at += 1;
    } else if (byte === 0x5d) {
      close(true);
      at += 1;
    } else if (ends[byte] === 1 && byte !== 0x2f) at += 1;
    else {
      const end = endOfWord(bytes, at);
      const text = bytes.toString('latin1', at, Math.min(end, at + maxWord));
      at = text === 'stream' && open.length === 0 ? stream(end) : end;
      word(text);
    }
  }
  return found;

  function push(isArray: boolean): void {
    intact(open.length < maxDepth);
    value('');
    const isTrailer = trailerIsNext && !isArray;
    open.push({ isArray, isTrailer, entries: new Map(), key: null, hasValue: false });
    trailerIsNext = false;
  }

  /** Steps over the stream whose dictionary was the last one, and keeps it when it holds objects. */
  function stream(start: number): number {
    const said = (key: string): string => before.get(key)?.join(' ').trim() ?? '';
    const end = endOfStream(bytes, start, said('/Length'));
    if (said('/Type') === '/ObjStm') {
      const line = bytes[start] === 0x0d && bytes[start + 1] === 0x0a ? 2 : 1;
      found.objectStreams.push({
        at: start,
        filter: said('/Filter'),
        hasParameters: before.has('/DecodeParms') && said('/DecodeParms') !== 'null',
        data: bytes.subarray(start + line, end - endOfData.length),
      });
    }
    return end;
  }

  function close(isArray: boolean): void {
    const frame = open.pop();
    intact(frame?.isArray === isArray);
    if (isArray) return;
    const said = (key: string): string => frame.entries.get(key)?.join(' ') ?? '';
    before = frame.entries;
    if (frame.isTrailer || said('/Type') === '/XRef') {
      found.hasTrailer = true;
      found.isEncrypted ||= frame.entries.has('/Encrypt');
    }
    if (said('/Type') === '/Pages' && !frame.entries.has('/Parent')) {
      const count = said('/Count');
      found.root = { at, count: /^\d{1,9}$/.test(count) ? Number(count) : null };
    }
  }

  function word(text: string): void {
    if (open.length === 0) trailerIsNext = text === 'trailer';
    const frame = open.at(-1);
    if (frame === undefined) return;
    if (frame.isArray) {
      // A list of filters is its words, as one filter is.
      const list = open.at(-2);
      const filters = list?.key === '/Filter' ? list.entries.get('/Filter') : undefined;
      if (filters !== undefined && filters.length < 4) filters.push(text);
      return;
    }
    if (!text.startsWith('/')) {
      value(text);
      return;
    }
    const name = text.replaceAll(/#([0-9a-f]{2})/gi, (_, code: string) =>
      String.fromCharCode(Number.parseInt(code, 16)),
    );
    // The name after a key is its value; any other name is the next key.
    if (frame.key !== null && !frame.hasValue) value(name);
    else {
      frame.key = name;
      frame.hasValue = false;
      if (keysRead.has(name)) frame.entries.set(name, []);
    }
  }

  /** Notes a word of the value of the key before it, or that there is one. */
  function value(text: string): void {
    const frame = open.at(-1);
    if (frame === undefined || frame.key === null) return;
    frame.hasValue = true;
    const words = frame.entries.get(frame.key);
    // Two words tell a number from a reference.
    if (words !== undefined && words.length < 2) words.push(text);
  }
}

/** The bytes that end a word: white space and the delimiters. */
const ends = new Uint8Array(256);
for (const sign of '\0\t\n\f\r ()<>[]{}/%') ends[sign.charCodeAt(0)] = 1;

function endOfWord(bytes: Buffer, start: number): number {
  let at = start + 1;
  while (at < bytes.length && ends[bytes[at] ?? 0] === 0) at += 1;
  return at;
}

function endOfLine(bytes: Buffer, start: number): number {
  let at = start;
  while (at < bytes.length && bytes[at] !== 0x0a && bytes[at] !== 0x0d) at += 1;
  return at;
}

/** Strings hold strings, and a backslash takes the meaning from the sign after it. */
function endOfString(bytes: Buffer, start: number): number {
  let depth = 0;
  for (let at = start; at < bytes.length; at += 1) {
    const byte = bytes[at];
    if (byte === 0x5c) at += 1;
    else if (byte === 0x28) depth += 1;
    else if (byte === 0x29) {
      depth -= 1;
      if (depth === 0) return at + 1;
    }
  }
  throw new Refusal('broken');
}

const endOfData = 'endstream';

/** By the length the dictionary states when the word stands there, else by the next word. */
function endOfStream(bytes: Buffer, start: number, length: string): number {
  if (/^\d{1,9}$/.test(length)) {
    const stated = start + Number(length);
    const near = bytes.toString('latin1', stated, stated + 16);
    const found = near.indexOf(endOfData);
    if (found !== -1 && /^\s*$/.test(near.slice(0, found).slice(2))) {
      return stated + found + endOfData.length;
    }
  }
  const end = bytes.indexOf(endOfData, start, 'latin1');
  intact(end !== -1);
  return end + endOfData.length;
}
