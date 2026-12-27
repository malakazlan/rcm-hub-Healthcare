import type { Transaction } from '@rcm/data';

export interface Holiday {
  /** The day that was asked, as YYYY-MM-DD. */
  day: string;
  /** The version that answers, to be kept with what rests on it; null when none does. */
  version: string | null;
  /** Null is unknown, for want of a version or of a list, and never "no". */
  isHoliday: boolean | null;
  /** The list that gives the answer, to be kept beside the version; null for unknown. */
  itemKey: string | null;
}

/**
 * The version of a shipped table that answers for the day of a fact, as of another day, or
 * null. Both are local days of the firm, as YYYY-MM-DD.
 */
export async function answeringVersion(
  tx: Transaction,
  table: string,
  factDay: string,
  asOfDay: string,
): Promise<string | null> {
  const [row] = await tx.query<{ version: string | null }>(
    'SELECT platform.answering_version($1, $2, $3) AS version',
    [table, factDay, asOfDay],
  );
  return row?.version ?? null;
}

/**
 * For each day, in the order given, whether it is a federal holiday. Ask for every day at
 * once: one call takes up to 3,660, and more are an error.
 */
export const holidays = (
  tx: Transaction,
  days: readonly string[],
  asOfDay: string,
): Promise<Holiday[]> =>
  tx.query<Holiday>(
    `SELECT pg_catalog.to_char(day::timestamp, 'YYYY-MM-DD') AS day, version, is_holiday AS "isHoliday",
            item_key AS "itemKey"
       FROM platform.holiday_day('holiday_list', $1::date[], $2)`,
    [days, asOfDay],
  );
