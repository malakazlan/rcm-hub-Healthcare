import type { DocumentKind } from '@rcm/catalogue';
import { DatabaseError } from '@rcm/data';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';
import { eventOf, partSeen, type OfPart } from './part.ts';

interface Removing extends OfPart {
  version: number;
  reason: string;
}

/** What the database says of an act that it does not do, as an answer to the caller. */
const answers: Readonly<Record<string, 'not_found' | 'conflict'>> = {
  not_found: 'not_found',
  conflict: 'conflict',
  // More than 30 days have gone by.
  too_late: 'conflict',
  // The received file failed a later scan.
  quarantined: 'conflict',
  // The same bytes were received again meanwhile.
  other_receipt_live: 'conflict',
};

/** The one row of a function of the database, or the answer to what it refused. */
async function done<R extends object>(
  { query }: HandlerContext,
  text: string,
  values: unknown[],
): Promise<R> {
  const [row] = await query<R>(text, values).catch((error: unknown) => {
    const answer = error instanceof DatabaseError && answers[error.constraint ?? ''];
    throw answer ? new RefusedWith(answer) : error;
  });
  if (row === undefined) throw new Error('a function of the removals gave no row');
  return row;
}

/** Takes a document out of use: nobody finds it from the commit on. */
export async function removePart(input: Removing, context: HandlerContext) {
  const { part, version, reason } = input;
  await partSeen(input, context);
  const { removal, state_before, file_unlive } = await done<{
    removal: string;
    state_before: string;
    file_unlive: boolean;
  }>(
    context,
    `SELECT removal_id AS removal, state_before, file_now_unlive AS file_unlive
       FROM files.part_remove($1, $2, $3)`,
    [part, version, reason],
  );
  await context.audit(eventOf(input, { part, reason, state_before, file_unlive }));
  context.made({ removal });
  return { removal };
}

export interface OfRemoval {
  /** Null for a document of the firm. */
  practice: string | null;
  removal: string;
}

/** Brings a document back to the state that it had when it was removed. */
export async function restorePart({ practice, removal }: OfRemoval, context: HandlerContext) {
  const restored = await done<{ part: string; practice: string | null; state: string }>(
    context,
    `SELECT part_id AS part, practice_id AS practice, state_now AS state
       FROM files.part_restore($1)`,
    [removal],
  );
  // Thrown, so that the restore is undone.
  if (restored.practice !== practice) throw new RefusedWith('not_found');
  const { part, state } = restored;
  const detail = { part, state };
  await context.audit(
    practice === null ? { detail } : { practice, record: { type: 'removal', id: removal }, detail },
  );
  context.made({ part, state });
  return { part, state };
}

interface Removed {
  id: string;
  part_id: string;
  practice_id: string | null;
  document_kind: DocumentKind | null;
  page_count: number | null;
  received_at: Date;
  file_name: string | null;
  reason_code: string;
  removed_at: Date;
  removed_by: string;
}

/** The documents of a practice that are out of use, to one who can bring them back. */
export async function listRemovals(
  { practice, limit }: { practice: string | null; limit: number },
  { query, audit }: HandlerContext,
) {
  const rows = await query<Removed>(
    `SELECT id, part_id, practice_id, document_kind, page_count, received_at, file_name, reason_code,
            removed_at, removed_by
       FROM files.removals_of($1, $2)`,
    [practice, limit],
  );
  const detail = { parts: rows.map(({ part_id }) => part_id) };
  await audit(practice === null ? { detail } : { practice, detail });
  return {
    removals: rows.map((row) => ({
      id: row.id,
      part: row.part_id,
      practice: row.practice_id,
      kind: row.document_kind,
      page_count: row.page_count,
      received_at: row.received_at.toISOString(),
      file_name: row.file_name,
      reason: row.reason_code,
      removed_at: row.removed_at.toISOString(),
      removed_by: row.removed_by,
    })),
  };
}

/** Gives up a received file whose check failed: its bytes can be sent again. */
export async function giveUpFile(
  { practice, received_file, reason }: { practice: string; received_file: string; reason: string },
  context: HandlerContext,
) {
  const { removal } = await done<{ removal: string }>(
    context,
    'SELECT files.file_give_up($1, $2, $3) AS removal',
    [practice, received_file, reason],
  );
  await context.audit({
    practice,
    record: { type: 'received_file', id: received_file },
    detail: { received_file, practice, reason },
  });
  context.made({ removal });
  return { removal };
}
