import type { Reason, Verdict } from '@rcm/authorize';
import { answers, answerOf, type Answer } from '@rcm/contract-answers';
import { DatabaseError, Refused, type ErrorKind } from '@rcm/data';
import type { Code } from '@rcm/logger';

/** Every answer but the good one. */
export type RefusalAnswer = Exclude<Answer, 'ok'>;

/** Whether a value is an answer that can be given for an error. */
const isRefusal = (answer: unknown): answer is RefusalAnswer =>
  typeof answer === 'string' && answer !== 'ok' && Object.hasOwn(answers, answer);

/**
 * Why a handler said no, where its answer alone would not tell us: for the log, and never for
 * the caller or the audit event. A new reason is a change to this list.
 */
const handlerReasons = Object.freeze([
  // A change of one's own rights (FR-P2-085).
  'own_rights',
  // A role that one person alone does not give (FR-P2-128).
  'second_person',
  // Fewer than two active administrators would be left to the firm (FR-P1-032).
  'last_administrators',
  // More in a day than the firm may (ST-P1-020).
  'limit',
] as const);
export type HandlerReason = (typeof handlerReasons)[number];

/**
 * What a function of the database says of a defect of ours, as the name of a constraint: for the
 * log alone too. Another name is not told.
 */
const databaseReasons = Object.freeze([
  // The kind of a notice has no rule in force, or tells a user and is about none (FR-P5-005).
  'notice_not_ready',
  'notice_user',
] as const);
type DatabaseReason = (typeof databaseReasons)[number];

/**
 * Thrown by a handler to say no with an answer of the list. A row that it does not find is
 * `not_found`, whether there is none or row security shows none: it cannot tell, and
 * neither can its caller.
 */
export class RefusedWith extends Refused {
  /** Not written again: an assignment throws. The instance stays open for what is put beside. */
  declare readonly answer: RefusalAnswer;
  /** Not written again either, and there without a reason too. */
  declare readonly why: HandlerReason | undefined;

  /** Past the types it throws, so that the act is failed for its caller and in its event. */
  constructor(answer: RefusalAnswer, why?: HandlerReason) {
    if (!isRefusal(answer)) throw new TypeError('a refusal has an answer of the list, but not ok');
    if (why !== undefined && !handlerReasons.includes(why)) {
      throw new TypeError('the reason of a refusal is one of the list');
    }
    super(`refused: ${answer}`);
    Object.defineProperty(this, 'answer', { value: answer, enumerable: true });
    Object.defineProperty(this, 'why', { value: why, enumerable: why !== undefined });
  }
}

/** Thrown before the handler for a caller whom `authorize` refused. Not for a handler. */
export class NotAuthorized extends RefusedWith {
  readonly reason: Reason;

  constructor({ answer, reason }: Extract<Verdict, { allowed: false }>) {
    super(answer as RefusalAnswer);
    this.reason = reason;
  }
}

/** What an error comes to: the one word for the caller, and what the log says of it. */
export interface Ending {
  answer: RefusalAnswer;
  code: Code;
  reason?: Reason | HandlerReason | DatabaseReason;
}

/** Any other error is ours, whatever it says of itself. */
const failed: Ending = { answer: 'failed', code: 'operation.failed' };

/** The ending of a call whose work threw. It throws for no value. */
export function endingOf(error: unknown): Ending {
  try {
    // First: what is not known to be undone is neither a refusal nor a deadlock.
    if ((Object(error) as { outcome?: unknown }).outcome === 'unknown') {
      return { answer: 'failed', code: 'operation.unrecorded' };
    }
    if (error instanceof Refused) {
      // A refusal of no stated kind says that it is not allowed, and no more.
      const told = error instanceof RefusedWith ? error : null;
      const reason = told instanceof NotAuthorized ? told.reason : told?.why;
      return {
        answer: told?.answer ?? 'refused',
        code: 'operation.refused',
        ...(reason !== undefined && { reason }),
      };
    }
    if (error instanceof DatabaseError) {
      const answer = answerOf(error.kind);
      if (!isRefusal(answer)) return failed;
      const reason = databaseReasons.find((name) => name === error.constraint);
      return {
        answer,
        code: error.kind === 'deadlock' ? 'operation.deadlock' : 'operation.failed',
        ...(reason !== undefined && { reason }),
      };
    }
    return failed;
  } catch {
    // A value whose reading fails.
    return failed;
  }
}

/** How a step goes on whose transaction was thrown away. */
export interface Retry {
  because: 'busy' | 'failed';
  counted: boolean;
}

/**
 * The errors that are no mistake of the work, and whether each is counted as a failure of the
 * step. A lock that somebody else held is not (record 055).
 */
const retries: ReadonlyMap<unknown, boolean> = new Map<ErrorKind, boolean>([
  ['lock_timeout', false],
  ['deadlock', false],
  ['serialization', true],
  ['busy', true],
  ['timeout', true],
  ['gone', true],
]);

/** The kind of an error of the database, or null for any other value. It throws for none. */
export function kindOf(error: unknown): ErrorKind | null {
  try {
    return error instanceof DatabaseError ? error.kind : null;
  } catch {
    return null;
  }
}

/** Whatever is not on the list is a failure, and counted. */
export function retryOf(error: unknown): Retry {
  const counted = retries.get(kindOf(error));
  return counted === undefined
    ? { because: 'failed', counted: true }
    : { because: 'busy', counted };
}
