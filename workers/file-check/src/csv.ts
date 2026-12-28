import { isUtf8 } from 'node:buffer';
import { intact, Refusal } from './refusal.ts';

const comma = 0x2c;
const quote = 0x22;
const lineFeed = 0x0a;
const carriageReturn = 0x0d;

/** Whether the first bytes of a file are text, when they may end inside a letter. */
export function beginsAsText(head: Buffer, isWhole: boolean): boolean {
  if (head.length === 0 || head.includes(0)) return false;
  // A letter has up to four bytes, so up to three of them may stand before the cut.
  return [0, 1, 2, 3]
    .slice(0, isWhole ? 1 : 4)
    .some((cut) => isUtf8(head.subarray(0, head.length - cut)));
}

/** Tests the text and that each record has as many fields as the first (RFC 4180). */
export function checkCsv(bytes: Buffer): void {
  if (!isUtf8(bytes) || bytes.includes(0)) throw new Refusal('csv_not_text');
  let at = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
  intact(at < bytes.length);

  let expected: number | null = null;
  while (at < bytes.length) {
    let fields = 1;
    at = endOfField(bytes, at);
    while (bytes[at] === comma) {
      fields += 1;
      at = endOfField(bytes, at + 1);
    }
    if (bytes[at] === carriageReturn && bytes[at + 1] === lineFeed) at += 1;
    intact(at >= bytes.length || bytes[at] === lineFeed);
    at += 1;
    expected ??= fields;
    if (fields !== expected) throw new Refusal('csv_columns');
  }
}

/** Where the field ends that begins here: at a comma, at the end of a line or of the file. */
function endOfField(bytes: Buffer, start: number): number {
  let at = start;
  if (bytes[at] !== quote) {
    while (at < bytes.length) {
      const byte = bytes[at];
      if (byte === comma || byte === lineFeed || byte === carriageReturn) break;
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
  intact(next === undefined || next === comma || next === lineFeed || next === carriageReturn);
  return at + 1;
}
