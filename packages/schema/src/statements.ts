/** One SQL statement, as far as the rules for migration files need to know it. */
export interface Statement {
  /** The line of its first word, counted as the caller counts. */
  line: number;
  /**
   * Its words in upper case and its marks, one each. A string or a dollar-quoted body is
   * `'?'` and a quoted name keeps its quotes, so that nothing inside them reads as a word.
   */
  words: string[];
}

/** The text cannot be read with certainty, so nothing of it may run. */
export class Unreadable extends Error {
  readonly line: number;

  constructor(what: string, line: number) {
    super(what);
    this.line = line;
  }
}

const quoted = "'?'";
const word = /[A-Za-z0-9_.]+/y;
// PostgreSQL's own list. JavaScript's `\s` also takes marks that PostgreSQL reads as letters.
const space = /[ \t\n\r\f\v]/;
const plainText = /^[\t\n\r\x20-\x7e]*$/;
const notAscii = 'a character outside ASCII where a name or a word stands';
const dollarTag = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;

/**
 * Cuts SQL into statements. It knows comments (nested ones too), strings with either kind
 * of escape, quoted names and dollar quotes, because a `;` or a word inside one of them is
 * not a statement. Where PostgreSQL could read the text another way than this does, it
 * refuses the text: a line break that is a lone carriage return, a letter outside ASCII or
 * a `$` in a name, a name or string with Unicode escapes, and a string continued on a
 * second line.
 */
export function readStatements(sql: string, firstLine = 1): Statement[] {
  const statements: Statement[] = [];
  let words: string[] = [];
  let startLine = firstLine;
  let line = firstLine;
  let at = 0;
  let lastWordEnd = -1;

  const push = (text: string): void => {
    if (words.length === 0) startLine = line;
    words.push(text);
  };
  const moveTo = (end: number): void => {
    for (; at < end; at += 1) if (sql[at] === '\n') line += 1;
  };
  const matchAt = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    return pattern.exec(sql)?.[0];
  };
  /** The place after the closing quote; a doubled quote, or one after `\`, does not close. */
  const endOfQuoted = (quote: string, hasEscapes: boolean, what: string): number => {
    for (let index = at + 1; index < sql.length; index += 1) {
      if (hasEscapes && sql[index] === '\\') index += 1;
      else if (sql[index] === quote && sql[index + 1] === quote) index += 1;
      else if (sql[index] === quote) return index + 1;
    }
    throw new Unreadable(`${what} that never ends`, line);
  };
  const endOfComment = (): number => {
    let depth = 0;
    for (let index = at; index < sql.length; index += 1) {
      const pair = sql.slice(index, index + 2);
      if (pair === '/*') depth += 1;
      if (pair === '*/') depth -= 1;
      if (pair === '/*' || pair === '*/') index += 1;
      if (depth === 0) return index + 1;
    }
    throw new Unreadable('a comment that never ends', line);
  };

  const loneReturn = /\r(?!\n)/.exec(sql);
  if (loneReturn) {
    // PostgreSQL ends a line comment there; an editor shows one line.
    const before = sql.slice(0, loneReturn.index).split('\n').length - 1;
    throw new Unreadable('a carriage return without a line feed', firstLine + before);
  }
  let lastWasString = false;

  while (at < sql.length) {
    const character = sql[at] ?? '';
    const tag = character === '$' ? matchAt(dollarTag) : undefined;
    const isString = character === "'";
    if (space.test(character)) {
      moveTo(at + 1);
      continue;
    }
    if (sql.startsWith('--', at)) {
      const end = sql.indexOf('\n', at);
      moveTo(end < 0 ? sql.length : end);
      continue;
    }
    if (sql.startsWith('/*', at)) {
      moveTo(endOfComment());
      continue;
    }
    if ((isString || character === '"') && sql[at - 1] === '&') {
      throw new Unreadable('a name or string with Unicode escapes', line);
    }
    if (isString && lastWasString) {
      // The second piece follows the escape rules of the first, which is easy to misread.
      throw new Unreadable('a string continued after a break', line);
    }
    lastWasString = isString;

    if (isString) {
      // E'...' is the one string form in which a backslash escapes the quote.
      const hasEscapes = lastWordEnd === at && words.at(-1) === 'E';
      if (hasEscapes) words.pop();
      push(quoted);
      moveTo(endOfQuoted("'", hasEscapes, 'a string'));
    } else if (character === '"') {
      const end = endOfQuoted('"', false, 'a quoted name');
      if (!plainText.test(sql.slice(at, end))) throw new Unreadable(notAscii, line);
      push(sql.slice(at, end));
      moveTo(end);
    } else if (tag !== undefined) {
      const end = sql.indexOf(tag, at + tag.length);
      if (end < 0) throw new Unreadable('a dollar-quoted body that never ends', line);
      push(quoted);
      moveTo(end + tag.length);
    } else if (character === ';') {
      if (words.length > 0) statements.push({ line: startLine, words });
      words = [];
      at += 1;
    } else if (character === '$') {
      // In a name PostgreSQL reads it as a letter; after one it never opens a quoted body.
      throw new Unreadable('a "$" that opens no quoted body', line);
    } else if (!plainText.test(character)) {
      throw new Unreadable(notAscii, line);
    } else {
      const name = matchAt(word);
      const text = name ?? character;
      if (name !== undefined && sql[at + text.length] === '$') {
        throw new Unreadable('a "$" that opens no quoted body', line);
      }
      push(text.toUpperCase());
      at += text.length;
      lastWordEnd = at;
    }
  }
  if (words.length > 0) statements.push({ line: startLine, words });
  return statements;
}

/**
 * The name that starts at a place in the words, schema included, and the place after it.
 * A part without quotes is in lower case, as PostgreSQL folds it. A quoted part loses its
 * quotes only when they change nothing, so `"platform" . "t"` and `platform.t` are one
 * name and `"T"` is another.
 */
export function nameAt(words: string[], start: number): { name: string; next: number } {
  let name = '';
  let next = start;
  while (next < words.length) {
    const part = words[next] ?? '';
    const continues = name === '' || name.endsWith('.') || part.startsWith('.');
    if (!continues || !/^(?:"|[A-Z0-9_.]+$)/.test(part)) break;
    if (/^"[a-z_][a-z0-9_]*"$/.test(part)) name += part.slice(1, -1);
    else name += part.startsWith('"') ? part : part.toLowerCase();
    next += 1;
  }
  return { name, next };
}
