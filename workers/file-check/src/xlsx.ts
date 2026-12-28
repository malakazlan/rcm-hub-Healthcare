import type { RefusalReason } from '@rcm/file-child-contract';
import { Refusal } from './refusal.ts';
import { unpack, type Found } from './zip.ts';

/** The two parts without which an archive is no workbook. */
export const mainParts = ['[Content_Types].xml', 'xl/workbook.xml'];

/**
 * What a part may not hold, in the order in which the reasons are given. The words are looked
 * for in the bytes and no part is parsed: a parser of XML that nobody has tested is a second
 * way in, and what the workbook says is read later, in a child of its own. Every part is
 * searched, because its name proves nothing about what it holds.
 */
const words: [RefusalReason, RegExp][] = [
  ['xlsx_external_entity', /<!ENTITY/],
  ['xlsx_doctype', /<!DOCTYPE/],
  // Any word but the one that is allowed, so that no other way to write it passes. The signs
  // after it are asked for because the end of a piece can cut the word.
  ['xlsx_external_link', /TargetMode ?= ?(?! |["']Internal["'])[^]{10}/],
];
const macroTypes = /macroEnabled|vnd\.ms-office\.vbaProject/i;

/** More than the longest of the words: what is kept of a piece to search it with the next. */
const kept = 256;

/** Unpacks each part in memory, piece by piece, and refuses the workbook for what it holds. */
export async function checkXlsx(parts: Found[]): Promise<void> {
  const reasons = new Set<RefusalReason>();
  for (const part of parts) {
    if (/(?:^|\/)vbaProject\.bin$/i.test(part.name)) reasons.add('xlsx_macro');
    if (/^xl\/externalLinks?\//i.test(part.name)) reasons.add('xlsx_external_link');
    let before = '';
    for await (const piece of unpack(part)) {
      // Without its empty bytes, a text of two bytes for each letter reads like any other.
      const letters = piece.toString('latin1').replaceAll('\0', '');
      const text = (before + letters).replaceAll(/\s+/g, ' ');
      for (const [reason, word] of words) if (word.test(text)) reasons.add(reason);
      if (part.name === mainParts[0] && macroTypes.test(text)) reasons.add('xlsx_macro');
      before = text.slice(-kept);
    }
  }
  const order: RefusalReason[] = ['xlsx_macro', ...words.map(([reason]) => reason)];
  const first = order.find((reason) => reasons.has(reason));
  if (first !== undefined) throw new Refusal(first);
}
