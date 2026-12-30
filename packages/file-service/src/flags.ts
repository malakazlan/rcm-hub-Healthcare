import { DatabaseError } from '@rcm/data';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';
import type { Rectangle } from '@rcm/picture';
import type { OfPart } from './part.ts';

export interface Decision {
  /** Null for a document of the firm. */
  practice: string | null;
  flag: string;
  decision: string;
}

interface Flag {
  id: string;
  page: string | null;
  region: Rectangle | null;
  flag_kind: 'hidden_or_differing_text' | 'several_patients' | 'failed_validation';
  raised_by: 'page_analysis' | 'embedded_text_comparison' | 'other_patient_scan' | 'validation';
  state: 'open' | 'resolved';
  decision: 'split_per_patient' | 'covers_one_patient' | 'confirmed_against_image' | null;
  resolved_at: Date | null;
}

/** What the database says of a call that it does not take, as an answer to the caller. */
const answers: Readonly<Record<string, 'not_found' | 'conflict' | 'invalid_input'>> = {
  not_found: 'not_found',
  conflict: 'conflict',
  flag_decision: 'invalid_input',
};
const refused = (error: unknown): never => {
  const answer = error instanceof DatabaseError && answers[error.constraint ?? ''];
  throw answer ? new RefusedWith(answer) : error;
};

/** Keeps what a person decided on a flag of the text of a document. */
export async function resolveFlag(
  { practice, flag, decision }: Decision,
  { query, audit, made }: HandlerContext,
) {
  const [resolved] = await query<{ outcome: 'resolved'; practice: string | null }>(
    'SELECT outcome, practice FROM files.flag_resolve($1, $2)',
    [flag, decision],
  ).catch(refused);
  // A flag is under its own practice alone: what was written goes with this refusal.
  if (resolved?.practice !== practice) throw new RefusedWith('not_found');
  // The record of an event is one of a practice: a flag of the firm is named in the detail.
  await audit(
    practice === null
      ? { detail: { flag, decision } }
      : { practice, record: { type: 'text_flag', id: flag }, detail: { decision } },
  );
  made({ flag });
  return { state: resolved.outcome };
}

/** The flags of the text of a document, for whoever has it open. */
export async function viewFlags(
  { practice, part }: OfPart,
  { query }: Pick<HandlerContext, 'query'>,
) {
  const flags = await query<Flag>(
    `SELECT id, page, region, flag_kind, raised_by, state, decision, resolved_at
       FROM files.flags_of($1, $2)`,
    [practice, part],
  ).catch(refused);
  return {
    flags: flags.map((flag) => ({
      ...flag,
      resolved_at: flag.resolved_at?.toISOString() ?? null,
    })),
  };
}
