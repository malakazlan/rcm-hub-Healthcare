import { createHash } from 'node:crypto';
import { asTablesOwner, type StepOptions, type StepQuery } from '@rcm/schema';
import type { HolidayList } from './bundle.ts';

/** A version of the holidays as the list of versions tells it. */
export interface VersionSummary {
  version: number;
  state: 'draft' | 'released';
  appliesFrom: string;
  coversFrom: string | null;
  coversTo: string | null;
  days: number;
  preparedBy: string;
  releasedBy: string | null;
}

/** What a second person reads before a release. */
export interface StoredVersion {
  /** The lines that the hash is of, but for the source: it stands in rows of its own. */
  lines: string[];
  /** As the database computes it from its rows. */
  sha256: string;
}

interface Row {
  table: string;
  version: number;
  owner: string;
  source: string;
  appliesFrom: string;
  coversFrom: string | null;
  coversTo: string | null;
  lists: HolidayList[];
  sha256: string;
}

/** The days of a version as both reads give them: a date as such has no form of its own. */
const days = `
  pg_catalog.to_char(v.applies_from::timestamp, 'YYYY-MM-DD') AS "appliesFrom",
  pg_catalog.to_char(v.covers_from::timestamp, 'YYYY-MM-DD') AS "coversFrom",
  pg_catalog.to_char(v.covers_to::timestamp, 'YYYY-MM-DD') AS "coversTo"`;

/** A step that reads: from its first statement on, the database refuses a write. */
const reading = <T>(
  url: string,
  work: (query: StepQuery) => Promise<T>,
  options?: StepOptions,
): Promise<T> =>
  asTablesOwner(
    url,
    async (query) => {
      await query('SET LOCAL transaction_read_only = on');
      return await work(query);
    },
    options,
  );

/** Every version of the holidays, by its number. */
export const storedVersions = (url: string, options?: StepOptions): Promise<VersionSummary[]> =>
  reading(
    url,
    (query) =>
      query<VersionSummary>(
        `SELECT v.version, v.state, ${days},
                (SELECT count(*)::integer
                   FROM platform.holiday_list AS l
                   JOIN platform.holiday_list_day AS d ON d.holiday_list = l.id
                  WHERE l.operator_table_version = v.id) AS days,
                v.prepared_by AS "preparedBy", v.released_by AS "releasedBy"
           FROM platform.operator_table_version AS v
          WHERE v.operator_table = 'holiday_list'
          ORDER BY v.version`,
      ),
    options,
  );

/**
 * What is not seen as a sign of its own: what draws nothing, moves a terminal or turns its
 * text around, every space but the plain one, and what is drawn over its neighbour, the later
 * parts of a Korean syllable among them.
 */
const unseen = /[\p{C}\p{M}\p{Z}\p{Default_Ignorable_Code_Point}\u2800\u1160-\u11FF\uD7B0-\uD7FF]/u;
const codeOf = (sign: string): string =>
  `\\u{${(sign.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`;
const widestRow = 60;
/** The columns of what is printed. A sign that is not of ASCII can take two. */
const widthOf = (text: string): number =>
  Array.from(text).reduce((sum, sign) => sum + (sign < '\u0080' ? 1 : 2), 0);

/**
 * A source in rows that a terminal of 80 columns does not cut again, each marked as a part of
 * it. A sign that could hide something stands as its code, and a backslash as two, so that
 * from the rows the source is known exactly.
 */
function rowsOf(source: string): string[] {
  const signs = Array.from(source);
  const rows: string[] = [];
  let row = '';
  /** The sign as it is printed after another one. */
  const written = (sign: string, before?: string): string => {
    if (sign === '\\') return '\\\\';
    if (sign === ' ' && before !== ' ') return sign;
    return unseen.test(sign) ? codeOf(sign) : sign;
  };
  for (const [at, sign] of signs.entries()) {
    let piece = written(sign, signs[at - 1]);
    if (piece === ' ') {
      const next = signs[at + 1];
      // Only between two signs of one row it is seen that there is one.
      const isBetween =
        row !== '' && next !== undefined && widthOf(row + piece + written(next, sign)) <= widestRow;
      if (!isBetween) piece = codeOf(sign);
    }
    if (widthOf(row + piece) > widestRow) {
      rows.push(row);
      row = '';
    }
    row += piece;
  }
  return [...rows, row].map((one) => `  | ${one}`);
}

/** The lines that `platform.operator_table_version_hash` is of, with these for the source. */
const linesOf = (row: Row, source: string[]): string[] => [
  'operator table version 1',
  `table ${row.table}`,
  `version ${String(row.version)}`,
  `owner ${row.owner}`,
  ...source,
  `applies_from ${row.appliesFrom}`,
  `covers_from ${row.coversFrom ?? '-'}`,
  `covers_to ${row.coversTo ?? '-'}`,
  ...row.lists.flatMap(({ year, itemKey, days: observed }) => [
    `list ${String(year)} ${itemKey}`,
    ...observed.map((day) => `day ${day}`),
  ]),
];

/** One version of the holidays, or null when there is none of that number. */
export async function storedVersion(
  url: string,
  version: number,
  options?: StepOptions,
): Promise<StoredVersion | null> {
  const [row] = await reading(
    url,
    (query) =>
      query<Row>(
        `SELECT v.operator_table AS "table", v.version, v.owner, v.source, ${days},
                coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                                   'year', l.year, 'itemKey', l.item_key,
                                   'days', ARRAY(SELECT pg_catalog.to_char(d.observed_on::timestamp, 'YYYY-MM-DD')
                                                   FROM platform.holiday_list_day AS d
                                                  WHERE d.holiday_list = l.id
                                                  ORDER BY d.observed_on))
                                 ORDER BY l.year)
                            FROM platform.holiday_list AS l
                           WHERE l.operator_table_version = v.id), '[]') AS lists,
                platform.operator_table_version_hash(v.id) AS sha256
           FROM platform.operator_table_version AS v
          WHERE v.operator_table = 'holiday_list' AND v.version = $1`,
        [version],
      ),
    options,
  );
  if (row === undefined) return null;
  const length = `source ${String(Buffer.byteLength(row.source))}:`;
  const hashed = linesOf(row, [`${length}${row.source}`])
    .map((line) => `${line}\n`)
    .join('');
  // Whoever releases it confirms the hash for having read the lines.
  if (createHash('sha256').update(hashed).digest('hex') !== row.sha256) {
    throw new Error('the lines are not those that the hash of the database is of');
  }
  return { lines: linesOf(row, [length, ...rowsOf(row.source)]), sha256: row.sha256 };
}
