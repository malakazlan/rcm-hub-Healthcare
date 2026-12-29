import type { DocumentKind } from '@rcm/catalogue';
import { DatabaseError } from '@rcm/data';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';
import { partSeen } from './part.ts';

interface Decision {
  practice: string;
  part: string;
  kind: DocumentKind;
  decision: 'confirmed' | 'corrected';
}

interface Decided {
  outcome: Decision['decision'];
  restricted: boolean;
  was: DocumentKind | null;
}

/** What the database says of a decision that it does not take, as an answer to the caller. */
const answers: Readonly<Record<string, 'not_found' | 'conflict'>> = {
  not_found: 'not_found',
  conflict: 'conflict',
  // Only a request that two holders of the kind's permission agree to leads out of it.
  two_people_needed: 'conflict',
};

/** Confirms the kind that code proposed for a document, or puts another in its place. */
export async function decideKind(input: Decision, context: HandlerContext) {
  const { practice, part, kind, decision } = input;
  await partSeen(input, context);
  const [decided] = await context
    .query<Decided>('SELECT outcome, restricted, was FROM files.kind_decide($1, $2, $3)', [
      part,
      kind,
      decision,
    ])
    .catch((error: unknown) => {
      const answer = error instanceof DatabaseError && answers[error.constraint ?? ''];
      throw answer ? new RefusedWith(answer) : error;
    });
  if (decided === undefined) throw new Error('the kind was not decided');
  const { outcome: state, restricted, was } = decided;
  await context.audit({
    practice,
    record: { type: 'part', id: part },
    detail: { kind, state, was, restricted },
  });
  context.made({ part });
  return { kind, restricted };
}
