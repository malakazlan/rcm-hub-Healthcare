import type { Reader } from './lists.ts';

/** All that a wording can hold beside its own words, each with the longest it can become. */
const longest = {
  /** 9999 */
  count: 4,
  /** YYYY-MM-DD */
  date: 10,
  practice: 80,
  /** `https://`, a host of 253 letters, a port, the path, and an identifier of 64. */
  link: 8 + 253 + 6 + 6 + 64,
} as const;
export type Variable = keyof typeof longest;
export const isVariable = (name: string): name is Variable => Object.hasOwn(longest, name);

/** A piece of a wording: its own words, or the place of a value. */
export type Piece = { readonly words: string } | { readonly variable: Variable };

export interface InAppTemplate {
  readonly channel: 'in_app';
}
export interface EmailTemplate {
  readonly channel: 'email';
  readonly reader: Reader;
  /** Its link can be used once, and ends with its use. */
  readonly singleUseLink: boolean;
}

export type TemplateWord =
  | 'not_text'
  | 'empty'
  | 'brace'
  | 'unknown_variable'
  | 'control_character'
  | 'address_in_words'
  | 'link_not_allowed'
  | 'link_twice'
  | 'link_for_outsider'
  | 'single_use_without_link'
  | 'too_long';

/** A wording is not made. The message names the part and the rule, and none of the words. */
export class TemplateRefused extends Error {
  readonly part: string;
  readonly word: TemplateWord;

  constructor(part: string, word: TemplateWord) {
    super(`wording refused: ${part}: ${word}`);
    this.part = part;
    this.word = word;
  }
}

const notInALine = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const notInAText = /[^\P{Cc}\n]|[\p{Zl}\p{Zp}]/u;

/** Reads the words of one part, or refuses them. */
function piecesOf(
  part: 'title' | 'line' | 'subject' | 'text',
  most: number,
  words: unknown,
): readonly Piece[] {
  const refuse = (word: TemplateWord): never => {
    throw new TemplateRefused(part, word);
  };
  if (typeof words !== 'string') return refuse('not_text');
  if (words.trim() === '') return refuse('empty');
  if ((part === 'text' ? notInAText : notInALine).test(words)) return refuse('control_character');
  // Every address in a message is the application's own, and the renderer writes it.
  if (/:\/\/|www\./i.test(words)) return refuse('address_in_words');

  const pieces = words.split(/(\{[^{}]*\})/).flatMap((piece, index): Piece[] => {
    if (index % 2 === 0) {
      if (/[{}]/.test(piece)) return refuse('brace');
      return piece === '' ? [] : [{ words: piece }];
    }
    const name = piece.slice(1, -1);
    return isVariable(name) ? [{ variable: name }] : refuse('unknown_variable');
  });
  const links = pieces.filter((piece) => 'variable' in piece && piece.variable === 'link').length;
  if (links > 0 && part !== 'text') return refuse('link_not_allowed');
  if (links > 1) return refuse('link_twice');
  const length = pieces
    .map((piece) => ('words' in piece ? piece.words.length : longest[piece.variable]))
    .reduce((sum, one) => sum + one, 0);
  return length > most ? refuse('too_long') : pieces;
}

const holdsLink = (pieces: readonly Piece[]): boolean =>
  pieces.some((piece) => 'variable' in piece && piece.variable === 'link');

/** The read words of every template that was made here, and of nothing that only looks like one. */
const inAppPieces = new WeakMap<object, Record<'title' | 'line', readonly Piece[]>>();
const emailPieces = new WeakMap<object, Record<'subject' | 'text', readonly Piece[]>>();
export const inAppPiecesOf = (template: object) => inAppPieces.get(template);
export const emailPiecesOf = (template: object) => emailPieces.get(template);

/** Makes the wording of a notice inside the application, or throws `TemplateRefused`. */
export function inAppTemplate(words: { title: string; line: string }): InAppTemplate {
  const template = Object.freeze({ channel: 'in_app' as const });
  inAppPieces.set(template, {
    title: piecesOf('title', 120, words.title),
    line: piecesOf('line', 300, words.line),
  });
  return template;
}

/**
 * Makes the wording of an email, or throws `TemplateRefused`. For someone who is not a user
 * the one link it may hold is a single-use link. No variable holds a name, and the author of
 * such a wording writes no name of a user into it.
 */
export function emailTemplate(words: {
  reader: Reader;
  subject: string;
  text: string;
  singleUseLink?: boolean;
}): EmailTemplate {
  const { reader, singleUseLink = false } = words;
  const subject = piecesOf('subject', 200, words.subject);
  const text = piecesOf('text', 10_000, words.text);
  if (singleUseLink && !holdsLink(text)) {
    throw new TemplateRefused('text', 'single_use_without_link');
  }
  if (reader === 'outsider' && holdsLink(text) && !singleUseLink) {
    throw new TemplateRefused('text', 'link_for_outsider');
  }
  const template = Object.freeze({ channel: 'email' as const, reader, singleUseLink });
  emailPieces.set(template, { subject, text });
  return template;
}
