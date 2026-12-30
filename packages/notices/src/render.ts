import { isDay, type Day } from '@rcm/time';
import type { NoticeCatalogue } from './catalogue.ts';
import type { Reader } from './lists.ts';
import { scan, type Rendered, type ScanRule } from './scan.ts';
import { emailPiecesOf, inAppPiecesOf, isVariable, type Piece, type Variable } from './template.ts';

/** The values of a wording: exactly those that it has a place for. */
export interface Values {
  /** 0 to 9,999. */
  readonly count?: number;
  /** A date that belongs to the event, never one of a claim or a patient. */
  readonly date?: Day;
  /** The internal short name of the practice, never its legal name. */
  readonly practice?: string;
  /** An identifier of 22 to 64 letters that says nothing by itself. */
  readonly link?: string;
}
export interface NotReady {
  readonly ok: false;
  readonly reason: 'not_ready';
}
/** Names the rule that found something, and never what it found. */
export interface Blocked {
  readonly ok: false;
  readonly reason: 'blocked';
  readonly rule: ScanRule;
}
export interface InAppWords {
  readonly ok: true;
  readonly title: string;
  readonly line: string;
}
export interface EmailWords {
  readonly ok: true;
  readonly subject: string;
  readonly text: string;
}

export interface NoticeRenderer {
  inApp(code: string, values: Values): InAppWords | NotReady;
  /**
   * `forbidden` holds what the act that raised the notice read from protected fields. An
   * email in which one of them stands is blocked, also where it is the name of the
   * practice or part of an ordinary word: do not pass the practice's name. At most 200
   * values, each with 3 to 200 characters, of which 3 are letters or digits.
   */
  email(
    code: string,
    reader: Reader,
    values: Values,
    forbidden: readonly string[],
  ): EmailWords | NotReady | Blocked;
}

const notReady: NotReady = Object.freeze({ ok: false, reason: 'not_ready' });

/** What each value has to be. The error says this, and never the value. */
const checks: Readonly<Record<Variable, { isRight: (value: unknown) => boolean; is: string }>> = {
  count: {
    isRight: (value) => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 9999,
    is: 'a whole number from 0 to 9999',
  },
  date: { isRight: isDay, is: 'a date from 2000-01-01 to 2100-12-31 as YYYY-MM-DD' },
  practice: {
    isRight: (value) =>
      typeof value === 'string' &&
      value.length <= 80 &&
      value.trim() !== '' &&
      /^[\p{L}0-9 .,&'()-]+$/u.test(value),
    is: "a name of 1 to 80 letters, digits, blanks and . , & ' ( ) -",
  },
  link: {
    isRight: (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{22,64}$/.test(value),
    is: 'an identifier of 22 to 64 letters, digits, _ and -',
  },
};

/** The text of each value of a wording. One that is wrong, missing or not used is refused. */
function textsOf(pieces: readonly Piece[], values: Values): Map<Variable, string> {
  const wanted = new Set(pieces.flatMap((piece) => ('variable' in piece ? [piece.variable] : [])));
  const given = new Map<string, unknown>(Object.entries(values));
  for (const name of given.keys()) {
    if (!isVariable(name)) throw new TypeError('a value was given that is no variable');
    if (!wanted.has(name)) throw new TypeError(`${name} is not used by this wording`);
  }
  return new Map(
    [...wanted].map((name) => {
      if (!given.has(name)) throw new TypeError(`${name} is missing`);
      const value = given.get(name);
      const { isRight, is } = checks[name];
      if (!isRight(value)) throw new TypeError(`${name} is not ${is}`);
      return [name, String(value)];
    }),
  );
}

const noSuchWording = (): never => {
  throw new TypeError('this kind has no such wording');
};

/** The address of the application as the start of a link: `https`, a host, a port if any. */
function originOf(address: string): string {
  if (URL.canParse(address)) {
    const { origin, protocol } = new URL(address);
    if (protocol === 'https:' && (address === origin || address === `${origin}/`)) return origin;
  }
  throw new TypeError('the address of the application is not https:// and a host alone');
}

/**
 * Turns the kinds of a catalogue into words. The identifier of a link stands behind the
 * `#`, which a browser sends to no server, so that no log of a server holds it.
 */
export function noticeRenderer(catalogue: NoticeCatalogue, address: string): NoticeRenderer {
  const linkStart = `${originOf(address)}/open#`;

  const fill = (pieces: readonly Piece[], texts: ReadonlyMap<Variable, string>): Rendered[] =>
    pieces.map((piece) => {
      if ('words' in piece) return { text: piece.words, isDate: false };
      const text = texts.get(piece.variable) ?? '';
      return {
        text: piece.variable === 'link' ? linkStart + text : text,
        isDate: piece.variable === 'date',
      };
    });
  const joined = (pieces: readonly Rendered[]): string => pieces.map(({ text }) => text).join('');

  return Object.freeze({
    inApp(code: string, values: Values) {
      const wording = catalogue.wordingOf(code);
      if (wording === 'not_ready') return notReady;
      const { title, line } = inAppPiecesOf(wording.inApp ?? noSuchWording()) ?? noSuchWording();
      const texts = textsOf([...title, ...line], values);
      return {
        ok: true as const,
        title: joined(fill(title, texts)),
        line: joined(fill(line, texts)),
      };
    },
    email(code: string, reader: Reader, values: Values, forbidden: readonly string[]) {
      const wording = catalogue.wordingOf(code);
      if (wording === 'not_ready') return notReady;
      const template = reader === 'user' ? wording.email : wording.emailToOutsider;
      const pieces = emailPiecesOf(template ?? noSuchWording()) ?? noSuchWording();
      const texts = textsOf([...pieces.subject, ...pieces.text], values);
      const subject = fill(pieces.subject, texts);
      const text = fill(pieces.text, texts);
      const rule = scan([...subject, { text: '\n', isDate: false }, ...text], forbidden);
      if (rule !== null) return { ok: false as const, reason: 'blocked' as const, rule };
      return { ok: true as const, subject: joined(subject), text: joined(text) };
    },
  });
}

/** What a list shows of a notice: its title and its line. */
export interface ListedWords {
  readonly title: string;
  readonly line: string;
}

/** For a notice that has no words here. It says that, and nothing of what the notice is about. */
const neutral: ListedWords = Object.freeze({
  title: 'A notice',
  line: 'The words of this notice are not available.',
});

/**
 * The words of a notice in the list of its reader, made when it is read. The kind of an old
 * notice can have lost its wording by a release, and that of a new one can be unknown to a
 * server that has not been replaced yet: such a notice is shown with the neutral line, and so
 * is one whose wording asks for a value that a list does not hold. It throws for none.
 */
export function listedWords(
  { kinds }: NoticeCatalogue,
  code: string,
  held: { readonly count: number; readonly date: string | null },
): ListedWords {
  const template = kinds.find((kind) => kind.code === code)?.wording?.inApp;
  const pieces = template && inAppPiecesOf(template);
  if (pieces === undefined) return neutral;
  const values: Partial<Record<Variable, unknown>> = held;
  const isHeld = (piece: Piece): boolean =>
    'words' in piece || checks[piece.variable].isRight(values[piece.variable]);
  if (![...pieces.title, ...pieces.line].every(isHeld)) return neutral;
  const written = (part: readonly Piece[]): string =>
    part.map((piece) => ('words' in piece ? piece.words : String(values[piece.variable]))).join('');
  return { title: written(pieces.title), line: written(pieces.line) };
}
