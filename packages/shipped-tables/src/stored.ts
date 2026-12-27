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
  /** The lines that the hash is of; in the source, what could draw a line stands as a code. */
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

/** What could end a line, move a terminal or turn its text around, each as its code. */
const harmless = (source: string): string =>
  source.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (sign) =>
    sign === '\n'
      ? '\\n'
      : sign
          .split('')
          .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
          .join(''),
  );

/** The lines that `platform.operator_table_version_hash` is of, with this for the source. */
const linesOf = (row: Row, source: string): string[] => [
  'operator table version 1',
  `table ${row.table}`,
  `version ${String(row.version)}`,
  `owner ${row.owner}`,
  `source ${String(Buffer.byteLength(row.source))}:${source}`,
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
  const hashed = linesOf(row, row.source)
    .map((line) => `${line}\n`)
    .join('');
  // Whoever releases it confirms the hash for having read the lines.
  if (createHash('sha256').update(hashed).digest('hex') !== row.sha256) {
    throw new Error('the lines are not those that the hash of the database is of');
  }
  return { lines: linesOf(row, harmless(row.source)), sha256: row.sha256 };
}
