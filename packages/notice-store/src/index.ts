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
