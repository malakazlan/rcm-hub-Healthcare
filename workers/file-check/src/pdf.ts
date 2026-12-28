import { limits } from '@rcm/file-child-contract';
import { intact, Refusal } from './refusal.ts';

const tailBytes = 2_048;
const maxDepth = 100;
/** No word that matters here is longer. */
const maxWord = 64;
const keysRead = new Set(['/Type', '/Parent', '/Count', '/Encrypt', '/Length']);

/** A dictionary or an array that is open where the walk stands. */
interface Frame {
  isArray: boolean;
  isTrailer: boolean;
  /** The keys of `keysRead` that the dictionary holds, each with the words of its value. */
  entries: Map<string, string[]>;
  key: string | null;
  hasValue: boolean;
}

interface Outline {
  hasTrailer: boolean;
  isEncrypted: boolean;
  /** What the root of the page tree says; the last one, in a file that was changed. */
  count: number | null;
}

/**
 * Tests the outline of a PDF and takes the number of its pages from its page tree. No stream
 * is decoded and nothing in it runs. The full parse, and the count of the pages that can be
 * drawn, belong to the child that draws them.
 */
export function checkPdf(bytes: Buffer): { pages: number } {
  const tail = bytes.toString('latin1', Math.max(0, bytes.length - tailBytes));
  intact(tail.includes('%%EOF'));
  const start = /^startxref\s+(\d{1,15})\s/.exec(tail.slice(tail.lastIndexOf('startxref')))?.[1];
  intact(start !== undefined && Number(start) < bytes.length);

  const { hasTrailer, isEncrypted, count } = outline(bytes);
  if (isEncrypted) throw new Refusal('password_protected');
  intact(hasTrailer && count !== null && count >= 1);
  if (count > limits.pages) throw new Refusal('over_pages');
  return { pages: count };
}

/** One pass over the words of the file, which reads no byte twice and steps over streams. */
function outline(bytes: Buffer): Outline {
  const found: Outline = { hasTrailer: false, isEncrypted: false, count: null };
  const open: Frame[] = [];
  let lengthBefore = '';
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
      at = text === 'stream' && open.length === 0 ? endOfStream(bytes, end, lengthBefore) : end;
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

  function close(isArray: boolean): void {
    const frame = open.pop();
    intact(frame?.isArray === isArray);
    if (isArray) return;
    const said = (key: string): string => frame.entries.get(key)?.join(' ') ?? '';
    lengthBefore = said('/Length');
    if (frame.isTrailer || said('/Type') === '/XRef') {
      found.hasTrailer = true;
      found.isEncrypted ||= frame.entries.has('/Encrypt');
    }
    if (said('/Type') === '/Pages' && !frame.entries.has('/Parent')) {
      const count = said('/Count');
      found.count = /^\d{1,9}$/.test(count) ? Number(count) : null;
    }
  }

  function word(text: string): void {
    if (open.length === 0) trailerIsNext = text === 'trailer';
    const frame = open.at(-1);
    if (frame === undefined || frame.isArray) return;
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

/** By the length the dictionary states when the word stands there, else by the next word. */
function endOfStream(bytes: Buffer, start: number, length: string): number {
  const word = 'endstream';
  if (/^\d{1,9}$/.test(length)) {
    const stated = start + Number(length);
    const near = bytes.toString('latin1', stated, stated + 16);
    const found = near.indexOf(word);
    if (found !== -1 && /^\s*$/.test(near.slice(0, found).slice(2))) {
      return stated + found + word.length;
    }
  }
  const end = bytes.indexOf(word, start, 'latin1');
  intact(end !== -1);
  return end + word.length;
}
