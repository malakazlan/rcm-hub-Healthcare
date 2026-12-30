import type { Transaction } from '@rcm/data';

/** What happened, as whoever raises the notice says it. Who is told is not theirs to say. */
export interface Raised {
  /** The code of a kind that is ready, such as `NT-09`. */
  kind: string;
  /** What it is about: a kind that tells a user is about their account. */
  subject: { type: string; id: string };
  /**
   * The identifier of the audit event of the act. One event has one notice of a kind: raised
   * again for the same one, nothing is written.
   */
  event: string;
  practice?: string;
  /** How many events are told of as one. Default: 1. */
  count?: number;
}

/**
 * Keeps a notice for its readers, in the transaction of the act that it tells of: it is there
 * when the act is, and an act whose notice is refused fails. The database works out who is told.
 * The date in its words is today at the firm.
 */
export async function raiseNotice(
  { query }: Pick<Transaction, 'query'>,
  { kind, subject, event, practice, count = 1 }: Raised,
): Promise<void> {
  await query('SELECT platform.notice_raise($1, $2, $3, $4, $5, platform.firm_today(), $6)', [
    ...[kind, practice ?? null, subject.type, subject.id, count, event],
  ]);
}

type Asking = Pick<Transaction, 'query'>;

/** A notice in the list of its reader, without its words: whoever shows it makes them. */
export interface Listed {
  /** The delivery to the reader, by which it is opened and a page goes on. */
  id: string;
  kind: string;
  /** How many events are told of as one. */
  count: number;
  /** As `YYYY-MM-DD`. */
  date: string | null;
  raisedAt: Date;
  openedAt: Date | null;
}

/**
 * The notices that were told to the person of the scope, newest first: those before the notice
 * `before`, at most `page` of them. One that is not theirs is refused by the constraint
 * `notice_before`, whosever it is and where it is of nobody.
 */
export const listNotices = (
  { query }: Asking,
  { before, page }: { before?: string | undefined; page: number },
): Promise<Listed[]> =>
  query<Listed>(
    `SELECT id, kind_code AS kind, event_count AS count, event_date::text AS date,
            raised_at AS "raisedAt", opened_at AS "openedAt"
       FROM platform.notices_of_self($1, $2)`,
    [before ?? null, page],
  );

/** How many of the notices of the person of the scope are not opened. */
export async function unopenedNotices({ query }: Asking): Promise<number> {
  const [row] = await query<{ unopened: number }>(
    'SELECT platform.notices_unopened_of_self() AS unopened',
  );
  if (row === undefined) throw new Error('the number is not told');
  return row.unopened;
}

/** Marks a notice of the person of the scope as opened. False: it is none of theirs. */
export async function openNotice({ query }: Asking, delivery: string): Promise<boolean> {
  const [row] = await query<{ opened: string | null }>(
    'SELECT platform.notice_open_of_self($1) AS opened',
    [delivery],
  );
  return typeof row?.opened === 'string';
}
