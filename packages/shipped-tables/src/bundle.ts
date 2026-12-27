import { createHash } from 'node:crypto';

/** A list of holidays: the days of one year, and 31 December of the year before it. */
export interface HolidayList {
  year: number;
  /** The same item across versions. */
  itemKey: string;
  /** Each as YYYY-MM-DD, in order. */
  days: string[];
}

/** A version of a shipped table as its bundle states it. */
export interface Bundle {
  /** The code of the table: the shape of the content follows from it. */
  table: 'holiday_list';
  version: number;
  /** The account of the operator that answers for the table. */
  owner: string;
  source: string;
  appliesFrom: string;
  /** The first and the last day it covers; both null when it covers every day. */
  coversFrom: string | null;
  coversTo: string | null;
  /** In the order of their years. */
  lists: HolidayList[];
}

export type ReadBundle =
  /** `sha256` is the hash of the version once it is loaded: what its releaser confirms. */
  | { ok: true; bundle: Bundle; sha256: string }
  /** Where the file is wrong and which rule it breaks. Neither repeats what it holds. */
  | { ok: false; place: string; rule: string };

const mostBytes = 3_000_000;
/** A bundle has five: itself, its content, the lists, a list and its days. */
const mostNested = 8;
const mostYears = 20;
const mostDays = 40;
const highestVersion = 1_000_000;
const longestSource = 1000;

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const itemKey = /^[a-z0-9][a-z0-9_.-]{0,119}$/;
const dayForm = /^[1-9]\d{3}-\d{2}-\d{2}$/;

/** Ends the reading: thrown and caught in this file. */
class Wrong extends Error {
  readonly place: string;
  readonly rule: string;

  constructor(place: string, rule: string) {
    super(`${place}: ${rule}`);
    this.place = place;
    this.rule = rule;
  }
}

/** The fields of an object that holds exactly these. */
function fieldsOf<Name extends string>(
  value: unknown,
  place: string,
  names: readonly Name[],
): Record<Name, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Wrong(place, 'is not an object');
  }
  if (Object.keys(value).some((name) => !(names as readonly string[]).includes(name))) {
    throw new Wrong(place, 'holds a field that is not known');
  }
  for (const name of names) {
    if (!Object.hasOwn(value, name)) throw new Wrong(`${place}.${name}`, 'is missing');
  }
  return value as Record<Name, unknown>;
}

function itemsOf(value: unknown, place: string, most: number, unit: string): unknown[] {
  if (!Array.isArray(value)) throw new Wrong(place, 'is not a list');
  // Nothing in it would be read as "there is no holiday", so it has to say something.
  if (value.length === 0) throw new Wrong(place, `holds no ${unit}`);
  if (value.length > most) {
    throw new Wrong(place, `holds more than ${String(most)} ${unit}s`);
  }
  return value;
}

/** The value, when it is a text of the form. */
const textOf = (form: RegExp, value: unknown, place: string, rule: string): string => {
  if (typeof value !== 'string' || !form.test(value)) throw new Wrong(place, rule);
  return value;
};

function wholeNumber(
  value: unknown,
  place: string,
  from: number,
  to: number,
  rule: string,
): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < from || value > to) {
    throw new Wrong(place, rule);
  }
  return value;
}

function dayOf(value: unknown, place: string): string {
  const day = textOf(dayForm, value, place, 'is not a day as YYYY-MM-DD');
  const at = new Date(`${day}T00:00:00Z`);
  // A day that the month does not have is none, or is read as one of the next month.
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) {
    throw new Wrong(place, 'is not a real date');
  }
  return day;
}

/** The days a version covers: both ends, or neither. */
function covered(
  from: unknown,
  to: unknown,
): { coversFrom: string | null; coversTo: string | null } {
  const [first, last] = ['manifest.covers_from', 'manifest.covers_to'];
  if (from === null && to === null) return { coversFrom: null, coversTo: null };
  if (from === null) throw new Wrong(first, 'is empty, and covers_to is not');
  if (to === null) throw new Wrong(last, 'is empty, and covers_from is not');
  const [coversFrom, coversTo] = [dayOf(from, first), dayOf(to, last)];
  if (coversTo < coversFrom) throw new Wrong(last, 'is before covers_from');
  return { coversFrom, coversTo };
}

function sourceOf(value: unknown): string {
  const isText =
    typeof value === 'string' &&
    value.trim() !== '' &&
    // In characters, as the table counts them.
    Array.from(value).length <= longestSource &&
    value.isWellFormed() &&
    !value.includes('\0');
  if (!isText) throw new Wrong('manifest.source', 'is not a text of 1 to 1000 characters');
  return value;
}

function listsOf(content: unknown): HolidayList[] {
  const place = 'content.lists';
  const { lists } = fieldsOf(content, 'content', ['lists']);
  const read: HolidayList[] = [];
  for (const [index, held] of itemsOf(lists, place, mostYears, 'year').entries()) {
    const at = `${place}[${String(index)}]`;
    const list = fieldsOf(held, at, ['year', 'item_key', 'days']);
    const year = wholeNumber(
      list.year,
      `${at}.year`,
      2000,
      2100,
      'is not a year from 2000 to 2100',
    );
    const key = textOf(
      itemKey,
      list.item_key,
      `${at}.item_key`,
      'is not of small letters, digits, dots, hyphens and underscores, at most 120',
    );
    if (read.some((other) => other.year === year)) throw new Wrong(`${at}.year`, 'is there twice');
    if (read.some((other) => other.itemKey === key)) {
      throw new Wrong(`${at}.item_key`, 'is there twice');
    }
    const days = new Set<string>();
    for (const [position, value] of itemsOf(list.days, `${at}.days`, mostDays, 'day').entries()) {
      const where = `${at}.days[${String(position)}]`;
      const day = dayOf(value, where);
      if (days.has(day)) throw new Wrong(where, 'is there twice');
      if (!day.startsWith(`${String(year)}-`) && day !== `${String(year - 1)}-12-31`) {
        throw new Wrong(where, 'is not a day of the year of its list, nor the one before it');
      }
      days.add(day);
    }
    read.push({ year, itemKey: key, days: [...days].sort() });
  }
  return read.sort((one, other) => one.year - other.year);
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The lines of a content, as `platform.operator_table_version_hash` writes them. */
const contentLines = (lists: HolidayList[]): string =>
  lists
    .flatMap(({ year, itemKey: key, days }) => [
      `list ${String(year)} ${key}\n`,
      ...days.map((day) => `day ${day}\n`),
    ])
    .join('');

const versionHash = (bundle: Bundle): string =>
  sha256(
    [
      'operator table version 1',
      `table ${bundle.table}`,
      `version ${String(bundle.version)}`,
      `owner ${bundle.owner}`,
      `source ${String(Buffer.byteLength(bundle.source))}:${bundle.source}`,
      `applies_from ${bundle.appliesFrom}`,
      `covers_from ${bundle.coversFrom ?? '-'}`,
      `covers_to ${bundle.coversTo ?? '-'}`,
      contentLines(bundle.lists),
    ].join('\n'),
  );

/** The place after the string that starts here, in a text that is JSON. */
function endOfString(text: string, start: number): number {
  let at = start + 1;
  while (text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
  return at + 1;
}

/** Every name that a bundle uses: a place says no other, because it would repeat the file. */
const names = new Set([
  ...['manifest', 'content', 'lists', 'year', 'item_key', 'days', 'table', 'version', 'owner'],
  ...['source', 'applies_from', 'covers_from', 'covers_to', 'sha256'],
]);

/**
 * Refuses an object that names a field twice, in a text that is JSON. The parser keeps the
 * last value and says nothing, so a reader of the file could have seen the other one.
 */
function eachNamedOnce(text: string): void {
  /** What is open: an object with its names so far, or a list; and where in it we are. */
  const open: { seen: Set<string> | null; at: string | number }[] = [];
  const place = (): string =>
    open
      .slice(0, -1)
      .map(({ at }) =>
        typeof at === 'number' ? `[${String(at)}]` : `.${names.has(at) ? at : '?'}`,
      )
      .join('')
      .replace(/^\./, '') || 'bundle';
  let isName = false;
  for (let index = 0; index < text.length; index += 1) {
    const mark = text[index];
    const inside = open.at(-1);
    if (mark === '{' || mark === '[') {
      if (open.length === mostNested) throw new Wrong('bundle', 'is nested too deeply');
      isName = mark === '{';
      open.push(isName ? { seen: new Set(), at: '' } : { seen: null, at: 0 });
    } else if (mark === '}' || mark === ']') {
      open.pop();
      isName = false;
    } else if (mark === ',' && inside !== undefined) {
      isName = inside.seen !== null;
      if (typeof inside.at === 'number') inside.at += 1;
    } else if (mark === '"') {
      const end = endOfString(text, index);
      if (isName && inside?.seen) {
        // Read as the parser reads it: one name can be spelt in many ways.
        const name = JSON.parse(text.slice(index, end)) as string;
        if (inside.seen.has(name)) throw new Wrong(place(), 'names a field twice');
        inside.seen.add(name);
        inside.at = name;
      }
      isName = false;
      index = end - 1;
    }
  }
}

function parsed(file: Uint8Array): unknown {
  const place = 'bundle';
  if (file.byteLength > mostBytes) throw new Wrong(place, 'is larger than 3 MB');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(file);
  } catch {
    throw new Wrong(place, 'is not text in UTF-8');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Wrong(place, 'is not JSON');
  }
  eachNamedOnce(text);
  return value;
}

/**
 * Reads the bytes of a bundle: one JSON document with a manifest and the content it is
 * about. Everything in it is asked for and nothing else is taken. The manifest's `sha256`
 * is that of the content written as lines, the lists by year and the days in order:
 * `list <year> <item_key>` and under it `day <day>`, each ended by a line feed.
 */
export function readBundle(file: Uint8Array): ReadBundle {
  try {
    const { manifest, content } = fieldsOf(parsed(file), 'bundle', ['manifest', 'content']);
    const stated = fieldsOf(manifest, 'manifest', [
      'table',
      'version',
      'owner',
      'source',
      'applies_from',
      'covers_from',
      'covers_to',
      'sha256',
    ]);
    if (stated.table !== 'holiday_list') {
      throw new Wrong('manifest.table', 'names no table that is read here');
    }
    const bundle: Bundle = {
      table: stated.table,
      version: wholeNumber(
        stated.version,
        'manifest.version',
        1,
        highestVersion,
        `is not a whole number from 1 to ${String(highestVersion)}`,
      ),
      owner: textOf(uuid, stated.owner, 'manifest.owner', 'is not an identifier in small letters'),
      source: sourceOf(stated.source),
      appliesFrom: dayOf(stated.applies_from, 'manifest.applies_from'),
      ...covered(stated.covers_from, stated.covers_to),
      lists: listsOf(content),
    };
    if (stated.sha256 !== sha256(contentLines(bundle.lists))) {
      throw new Wrong('manifest.sha256', 'is not the SHA-256 of the content');
    }
    return { ok: true, bundle, sha256: versionHash(bundle) };
  } catch (error) {
    if (error instanceof Wrong) return { ok: false, place: error.place, rule: error.rule };
    throw error;
  }
}
