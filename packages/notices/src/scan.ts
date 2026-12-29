export type ScanRule =
  'digit_run' | 'date' | 'email_address' | 'forbidden_value' | 'reserved_identifier';

/** The start of every invented member number, which an email of the product never holds. */
export const reservedPrefix = 'ZZSYN';

/** A piece of a rendered email, and whether it is the date that the caller gave. */
export interface Rendered {
  readonly text: string;
  readonly isDate: boolean;
}

/**
 * One spelling for what reads alike: compatibility forms such as full-width digits become
 * the plain ones, and accents, invisible characters and the case go. Letters of another
 * alphabet stay what they are.
 */
const plain = (text: string): string =>
  text
    .normalize('NFKD')
    .toUpperCase()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}]/gu, '');

/** Only the letters and the digits, without a gap. */
const folded = (text: string): string => plain(text).replace(/[^\p{L}\p{N}]/gu, '');

// Blanks and line breaks, dots, dashes, round brackets and a plus do not end a run.
const digitRun = /(?:\p{Nd}[\s.\p{Pd}()+]*){9}/u;
const emailAddress = /[^\s@]\s*@\s*[^\s@]/u;

const month =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const day = '\\d{1,2}(?:st|nd|rd|th)?';
/** A date in one of the forms that are searched for. A line break in it changes nothing. */
const dates = [
  String.raw`\d{4}\s*\p{Pd}\s*\d{1,2}\s*\p{Pd}\s*\d{1,2}`,
  String.raw`\d{1,2}\s*/\s*\d{1,2}\s*/\s*\d{4}`,
  String.raw`\d{1,2}\s*\p{Pd}\s*\d{1,2}\s*\p{Pd}\s*\d{4}`,
  String.raw`${month}\s*${day}\s*,?\s*\d{4}`,
  String.raw`${day}\s*${month}\s*,?\s*\d{4}`,
].map((form) => new RegExp(form, 'gu'));

/** Whether the text holds a date in any place but those of the caller's own date. */
function holdsOtherDate(pieces: readonly Rendered[]): boolean {
  const own = new Set<string>();
  let text = '';
  for (const piece of pieces) {
    const start = text.length;
    text += plain(piece.text);
    if (piece.isDate) own.add(`${String(start)}-${String(text.length)}`);
  }
  return dates.some((form) =>
    [...text.matchAll(form)].some(
      ({ index, 0: found }) => !own.has(`${String(index)}-${String(index + found.length)}`),
    ),
  );
}

const most = 200;
const fewest = 3;

/**
 * The values to search for, folded, or a `TypeError`. One with too little left to search
 * for would block every email or none, so it is refused and not passed over.
 */
function searchedFor(values: unknown): string[] {
  const held: unknown[] = Array.isArray(values) && values.length <= most ? values : [undefined];
  return held.map((value) => {
    const search = typeof value === 'string' && value.length <= most ? folded(value) : '';
    if (search.length < fewest) {
      throw new TypeError(
        'the forbidden values are not a list of at most 200 texts of 3 to 200 characters',
      );
    }
    return search;
  });
}

/**
 * Searches a rendered email for what could be of a patient, and names the first rule that
 * finds something, never what it found. It blocks in doubt: a forbidden value counts also
 * inside a longer word, and across blanks and punctuation.
 */
export function scan(pieces: readonly Rendered[], forbidden: readonly string[]): ScanRule | null {
  const values = searchedFor(forbidden);
  const whole = pieces.map(({ text }) => text).join('');
  const text = plain(whole);
  const letters = folded(whole);

  if (digitRun.test(text)) return 'digit_run';
  if (holdsOtherDate(pieces)) return 'date';
  if (emailAddress.test(text)) return 'email_address';
  if (values.some((value) => letters.includes(value))) return 'forbidden_value';
  if (letters.includes(folded(reservedPrefix))) return 'reserved_identifier';
  return null;
}
