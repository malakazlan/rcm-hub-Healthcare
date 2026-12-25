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

/** The text ends inside a string, a quoted name, a quoted body or a comment. */
export class Unreadable extends Error {
  readonly line: number;

  constructor(what: string, line: number) {
    super(`${what} that never ends`);
    this.line = line;
  }
}

const quoted = "'?'";
const word = /[A-Za-z0-9_$.]+/y;
const dollarTag = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;

/**
 * Cuts SQL into statements. It knows comments (nested ones too), strings with either kind
 * of escape, quoted names and dollar quotes, because a `;` or a word inside one of them is
 * not a statement. What it cannot read to the end it refuses.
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
    throw new Unreadable(what, line);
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
    throw new Unreadable('a comment', line);
  };

  while (at < sql.length) {
    const character = sql[at] ?? '';
    const tag = character === '$' ? matchAt(dollarTag) : undefined;
    if (/\s/.test(character)) {
      moveTo(at + 1);
    } else if (sql.startsWith('--', at)) {
      const end = sql.indexOf('\n', at);
      moveTo(end < 0 ? sql.length : end);
    } else if (sql.startsWith('/*', at)) {
      moveTo(endOfComment());
    } else if (character === "'") {
      // E'...' is the one string form in which a backslash escapes the quote.
      const hasEscapes = lastWordEnd === at && words.at(-1) === 'E';
      if (hasEscapes) words.pop();
      push(quoted);
      moveTo(endOfQuoted("'", hasEscapes, 'a string'));
    } else if (character === '"') {
      const end = endOfQuoted('"', false, 'a quoted name');
      push(sql.slice(at, end));
      moveTo(end);
    } else if (tag !== undefined) {
      const end = sql.indexOf(tag, at + tag.length);
      if (end < 0) throw new Unreadable('a dollar-quoted body', line);
      push(quoted);
      moveTo(end + tag.length);
    } else if (character === ';') {
      if (words.length > 0) statements.push({ line: startLine, words });
      words = [];
      at += 1;
    } else {
      const text = matchAt(word) ?? character;
      push(text.toUpperCase());
      at += text.length;
      lastWordEnd = at;
    }
  }
  if (words.length > 0) statements.push({ line: startLine, words });
  return statements;
}

/**
 * The name that starts at a place in the words, schema included, without quotes and in
 * lower case, and the place after it. `"platform" . "t"` and `platform.t` are one name.
 */
export function nameAt(words: string[], start: number): { name: string; next: number } {
  let name = '';
  let next = start;
  while (next < words.length) {
    const part = words[next] ?? '';
    const continues = name === '' || name.endsWith('.') || part.startsWith('.');
    if (!continues || !/^(?:"|[A-Z0-9_$.]+$)/.test(part)) break;
    name += part.startsWith('"') ? part.slice(1, -1).replaceAll('""', '"') : part.toLowerCase();
    next += 1;
  }
  return { name: name.toLowerCase(), next };
}
