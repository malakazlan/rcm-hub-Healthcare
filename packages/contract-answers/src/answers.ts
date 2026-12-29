/**
 * Every answer a caller of the interface can get. The words are for a person: they say no
 * more than the name does, so that nobody learns from them why a call was refused.
 */
const listed = {
  ok: { status: 200, retry: false, words: 'This was done.' },
  invalid_input: {
    status: 400,
    retry: false,
    words: 'Something that was sent is not in the right form.',
  },
  key_missing: {
    status: 400,
    retry: false,
    words: 'This change came without the key that keeps it from being made twice.',
  },
  signed_out: { status: 401, retry: false, words: 'You are not signed in.' },
  reauthenticate: { status: 401, retry: false, words: 'Please sign in again to go on.' },
  refused: { status: 403, retry: false, words: 'You cannot do this.' },
  firm_state: { status: 403, retry: false, words: 'This is not available at present.' },
  needs_second_person: {
    status: 403,
    retry: false,
    words: 'This needs the approval of a second person.',
  },
  /** The proof beside the cookie of a session is not that of its token: a new one is asked for. */
  proof_stale: { status: 403, retry: false, words: 'Please try that again.' },
  /** The same for what does not exist and for what is outside the scope of the caller. */
  not_found: { status: 404, retry: false, words: 'This was not found.' },
  in_progress: { status: 409, retry: true, words: 'This is still being worked on.' },
  conflict: { status: 409, retry: false, words: 'This does not fit what is stored now.' },
  key_reused: {
    status: 422,
    retry: false,
    words: 'This key was already used for something else.',
  },
  busy: { status: 503, retry: true, words: 'This could not be done just now, please try again.' },
  failed: { status: 500, retry: false, words: 'Something went wrong on our side.' },
} as const satisfies Record<string, { status: number; retry: boolean; words: string }>;

Object.values(listed).forEach((answer) => Object.freeze(answer));

/** `retry`: the same call may be sent again as it is. */
export const answers = Object.freeze(listed);
export type Answer = keyof typeof answers;

/** The kinds of a database error that are no defect of ours. */
const byKind: ReadonlyMap<string, Answer> = new Map<string, Answer>([
  ['busy', 'busy'],
  ['timeout', 'busy'],
  ['lock_timeout', 'busy'],
  ['deadlock', 'busy'],
  ['serialization', 'busy'],
  ['unique', 'conflict'],
  ['reference', 'conflict'],
  ['check', 'conflict'],
  ['denied', 'not_found'],
]);

/** The answer to a database error of this kind. A kind that is not known here is a defect. */
export const answerOf = (kind: string): Answer => byKind.get(kind) ?? 'failed';
