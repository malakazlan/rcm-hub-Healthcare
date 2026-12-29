import type { RefusalReason } from '@rcm/file-child-contract';
import { Refusal } from './refusal.ts';
import { unpack, type Found } from './zip.ts';

/** The two parts without which an archive is no workbook. */
export const mainParts = ['[Content_Types].xml', 'xl/workbook.xml'];

/**
 * Any word but the one that is allowed, so that no other way to write it passes. The signs
 * after it are asked for because the end of a piece can cut the word.
 */
const elsewhere = /TargetMode ?= ?(?! |["']Internal["'])[^]{10}/;

/**
 * What a part may not hold, in the order in which the reasons are given. The words are looked
 * for in the bytes and no part is parsed: a parser of XML that nobody has tested is a second
 * way in, and what the workbook says is read later, in a child of its own. Every part is
 * searched, because its name proves nothing about what it holds.
 */
const words: [RefusalReason, RegExp][] = [
  ['xlsx_external_entity', /<!ENTITY/],
  ['xlsx_doctype', /<!DOCTYPE/],
  ['xlsx_external_link', elsewhere],
  // One that was not taken out, because of its kind or because it could not be read whole.
  ['xlsx_external_link', /<(?:[^\s<>"'/:=]+:)?Relationship[ />]/],
];
/** A letter written by its number could hide the other two; a real list of types has none. */
const macroTypes = /macroEnabled|vnd\.ms-office\.vbaProject|&#/i;

/** A relationship, whole. No value of an attribute can hold the sign that begins a tag. */
const relationship =
  /<(?:[^\s<>"'/:=]+:)?Relationship((?: [^<>"']*(?:"[^<"]*"[^<>"']*|'[^<']*'[^<>"']*)*)?)>/g;
const attribute = /([^\s"'=]+) ?= ?("[^"]*"|'[^']*')/g;
/** The kind of a link that a person may follow and that nothing follows by itself. */
const webLink =
  /^http:\/\/(?:schemas\.openxmlformats\.org\/officeDocument\/2006|purl\.oclc\.org\/ooxml\/officeDocument)\/relationships\/hyperlink$/;
/** Kinds that bring in data from elsewhere, or a program, wherever they lead. */
const foreign =
  /relationships\/(?:externalLink|xlExternalLinkPath|oleObject|connections|queryTable)/i;

/** More than the longest of the words: what is kept of a piece to search it with the next. */
const kept = 256;
/** The longest tag that is read as one. The words are looked for in a longer one all the same. */
const maxTag = 16_384;

/** Unpacks each part in memory, piece by piece, and refuses the workbook for what it holds. */
export async function checkXlsx(parts: Found[]): Promise<void> {
  const reasons = new Set<RefusalReason>();
  for (const part of parts) {
    if (/(?:^|\/)vbaProject\.bin$/i.test(part.name)) reasons.add('xlsx_macro');
    if (/^xl\/externalLinks?\//i.test(part.name)) reasons.add('xlsx_external_link');
    if (/(?:^|\/)connections\.xml$/i.test(part.name)) reasons.add('xlsx_external_link');
    const search = (text: string): void => {
      if (part.name === mainParts[0] && macroTypes.test(text)) reasons.add('xlsx_macro');
      const rest = text.replaceAll(relationship, (tag: string, attributes: string) => {
        const kind = kindOfRelationship(attributes);
        const isKept =
          kind !== null &&
          !foreign.test(kind) &&
          (webLink.test(kind) || !elsewhere.test(tag + ' '.repeat(10)));
        return isKept ? ' ' : tag;
      });
      for (const [reason, word] of words) if (word.test(rest)) reasons.add(reason);
    };
    let before = '';
    for await (const piece of unpack(part)) {
      // Without its empty bytes, a text of two bytes for each letter reads like any other.
      const letters = piece.toString('latin1').replaceAll('\0', '');
      const text = (before + letters).replaceAll(/\s+/g, ' ');
      // The last tag may go on in the next piece, and is looked at with it.
      const cut = text.lastIndexOf('<');
      const isLong = cut === -1 || text.length - cut > maxTag;
      search(isLong ? text : text.slice(0, cut));
      before = isLong ? text.slice(-kept) : text.slice(cut);
    }
    search(before);
  }
  const order: RefusalReason[] = ['xlsx_macro', ...words.map(([reason]) => reason)];
  const first = order.find((reason) => reasons.has(reason));
  if (first !== undefined) throw new Refusal(first);
}

/** The one kind that a relationship states in plain letters, `''` without one, null else. */
function kindOfRelationship(attributes: string): string | null {
  const kinds = [...attributes.matchAll(attribute)]
    .filter(([, name]) => name === 'Type')
    .map(([, , value = '']) => value.slice(1, -1));
  const [kind = ''] = kinds;
  return kinds.length > 1 || kind.includes('&') ? null : kind;
}
