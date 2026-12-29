import { isUtf8 } from 'node:buffer';
import { intact, Refusal } from './refusal.ts';

const quote = 0x22;
const lineFeed = 0x0a;
const carriageReturn = 0x0d;
/** Comma, tab, semicolon. */
const separators = [0x2c, 0x09, 0x3b];
const blanks = [0x20, 0x09, lineFeed, carriageReturn];

/** Whether the first bytes of a file are text, when they may end inside a letter. */
export function beginsAsText(head: Buffer, isWhole: boolean): boolean {
  if (head.length === 0 || head.includes(0)) return false;
  // A letter has up to four bytes, so up to three of them may stand before the cut.
  return [0, 1, 2, 3]
    .slice(0, isWhole ? 1 : 4)
    .some((cut) => isUtf8(head.subarray(0, head.length - cut)));
}

/**
 * Tests the text and that each record has as many fields as the first (RFC 4180), two at the
 * least. The sign between the fields is the one of the first line.
 */
export function checkCsv(bytes: Buffer): void {
  const start = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
  if (isOtherText(bytes, start)) throw new Refusal('not_a_kind');
  if (!isUtf8(bytes) || bytes.includes(0)) throw new Refusal('csv_not_text');
  let at = start;
  while (bytes[at] === lineFeed || bytes[at] === carriageReturn) at += 1;
  intact(at < bytes.length);

  const separator = separatorOf(bytes, at);
  let expected: number | null = null;
  while (at < bytes.length) {
    let fields = 1;
    at = endOfField(bytes, at, separator);
    while (bytes[at] === separator) {
      fields += 1;
      at = endOfField(bytes, at + 1, separator);
    }
    if (bytes[at] === carriageReturn && bytes[at + 1] === lineFeed) at += 1;
    intact(at >= bytes.length || bytes[at] === lineFeed);
    at += 1;
    expected ??= fields;
    if (fields !== expected) throw new Refusal('csv_columns');
  }
}

/** A script and a page of marks are text as well, and may even have columns. */
function isOtherText(bytes: Buffer, start: number): boolean {
  let at = start;
  while (blanks.includes(bytes[at] ?? 0)) at += 1;
  return bytes[at] === 0x3c || (bytes[at] === 0x23 && bytes[at + 1] === 0x21);
}

/** The sign that parts the fields of the first line, a comma before the others. */
function separatorOf(bytes: Buffer, start: number): number {
  const found = new Set<number>();
  let isQuoted = false;
  for (let at = start; at < bytes.length; at += 1) {
    const byte = bytes[at] ?? 0;
    if (byte === quote) isQuoted = !isQuoted;
    else if (isQuoted) continue;
    else if (byte === lineFeed) break;
    else if (separators.includes(byte)) found.add(byte);
  }
  const separator = separators.find((sign) => found.has(sign));
  if (separator === undefined) throw new Refusal('csv_columns');
  return separator;
}

/** Where the field ends that begins here: at a separator, at the end of a line or of the file. */
function endOfField(bytes: Buffer, start: number, separator: number): number {
  let at = start;
  if (bytes[at] !== quote) {
    while (at < bytes.length) {
      const byte = bytes[at];
      if (byte === separator || byte === lineFeed || byte === carriageReturn) break;
      intact(byte !== quote);
      at += 1;
    }
    return at;
  }
  for (;;) {
    at = bytes.indexOf(quote, at + 1);
    intact(at !== -1);
    // Two quotes are one of the text.
    if (bytes[at + 1] !== quote) break;
    at += 1;
  }
  const next = bytes[at + 1];
  intact(next === undefined || next === separator || next === lineFeed || next === carriageReturn);
  return at + 1;
}
