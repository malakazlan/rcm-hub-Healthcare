import { DatabaseError } from '@rcm/data';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';

export interface WantedHold {
  scope: 'firm' | 'practice' | 'document';
  /** The practice, or that of the document. A document of the firm has none. */
  practice?: string | undefined;
  part?: string | undefined;
  reason: string;
}

/** Whether what is named is what a hold of its scope covers. */
export const namesItsScope = ({ scope, practice, part }: WantedHold): boolean =>
  scope === 'document'
    ? part !== undefined
    : part === undefined && (practice !== undefined) === (scope === 'practice');

/**
 * The practice of an event. The trail takes one that the caller is assigned to alone: whoever may
 * for the whole firm reaches the others too, and then the detail names it.
 */
const ofEvent = (practice: string | null, { principal }: Pick<HandlerContext, 'principal'>) =>
  practice !== null &&
  (principal.everyPractice || principal.practices.includes(practice)) && { practice };

/** Sets a hold. Whoever named what is hidden from them, or not there, is told that it is not. */
export async function setHold(input: WantedHold, context: HandlerContext) {
  const { query, audit, made } = context;
  const { scope, practice = null, part = null, reason } = input;
  const [row] = await query<{ hold: string }>('SELECT files.hold_set($1, $2, $3, $4) AS hold', [
    scope,
    practice,
    part,
    reason,
  ]).catch((error: unknown) => {
    const isAbsent =
      error instanceof DatabaseError &&
      (error.constraint === 'not_found' || error.constraint === 'legal_hold_practice');
    throw isAbsent ? new RefusedWith('not_found') : error;
  });
  if (row === undefined) throw new Error('the hold was not set');
  const { hold } = row;
  // The reason can name a patient: it is in no event.
  await audit({
    ...ofEvent(practice, context),
    record: { type: 'legal_hold', id: hold },
    detail: { scope, ...(part !== null ? { part } : practice !== null && { practice }) },
  });
  made({ hold });
  return { hold };
}

interface Wanted {
  practice?: string | undefined;
  after?: string | undefined;
  limit: number;
}

interface Hold {
  id: string;
  scope_kind: WantedHold['scope'];
  practice_id: string | null;
  part_id: string | null;
  copied_from_id: string | null;
  reason: string | null;
  set_by: string;
  set_at: Date;
}

/** The active holds of the firm that the caller may see, or those that cover a practice. */
export async function listHolds(wanted: Wanted, context: HandlerContext) {
  const { query, audit } = context;
  const { practice = null, after = null, limit } = wanted;
  const rows = await query<Hold>(
    `SELECT id, scope_kind, practice_id, part_id, copied_from_id, reason, set_by, set_at
       FROM files.holds_of($1, $2, $3)`,
    [practice, after, limit],
  );
  await audit({
    ...ofEvent(practice, context),
    detail: {
      ...(practice !== null && { practice }),
      parts: rows.flatMap(({ part_id }) => part_id ?? []),
    },
  });
  return {
    holds: rows.map(({ id, scope_kind, practice_id, part_id, copied_from_id, set_at, ...row }) => ({
      ...row,
      hold: id,
      scope: scope_kind,
      practice: practice_id,
      part: part_id,
      copied_from: copied_from_id,
      set_at: set_at.toISOString(),
    })),
  };
}
