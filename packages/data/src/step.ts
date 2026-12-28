/**
 * What a step of a firm's job is to this package: who it works for, how its work ends, and
 * what the functions of the database answer. The transaction itself is opened in
 * `database.ts`, where the client is.
 */
import type { Act, AuditEvent, Database, Transaction } from './database.ts';
import { DatabaseError } from './errors.ts';

/**
 * For whom and for what a step runs: what its opener read from the rows. It is no
 * `Principal`: a step has no session, no last authentication and no place abroad.
 */
export interface StepPrincipal {
  stepId: string;
  jobId: string;
  /** The code of its kind. */
  kind: string;
  subject: { kind: string; id: string };
  purpose: string;
  accountId: string;
  firmId: string;
  /** A suspended firm opens too: what is done with that is for the caller to say. */
  firmState: string;
  restrictedAdministration: boolean;
  everyPractice: boolean;
  /** Empty when `everyPractice`. */
  practices: readonly string[];
  /** What the person who started the job may do now, as in a `Principal`. */
  permissions: readonly { name: string; mark: string }[];
}

/** What the work of a step may do with its transaction: a `Transaction`, but for whom it is. */
export interface StepTransaction extends Pick<Transaction, 'query' | 'takeLocks'> {
  principal: StepPrincipal;
  attempt: <T>(work: (tx: StepTransaction) => Promise<T>) => Promise<T>;
}

/** The same, of a step that leaves an audit event. Its attempts are handles of it too. */
export interface ActStepTransaction extends Omit<StepTransaction, 'attempt'> {
  /**
   * Writes one event of the step, as `audit` of an act does: of the work with the outcome
   * `done`, of `whenUsedUp` with `failed`. The job, and its person without a session, are
   * the package's to say.
   */
  audit: (event?: AuditEvent) => Promise<string>;
  attempt: <T>(work: (tx: ActStepTransaction) => Promise<T>) => Promise<T>;
}

/**
 * How a step ends: it is finished; it waits again, for 0 to 86,400 whole seconds, and the
 * failure is counted or not; or it has failed for good.
 */
export type StepEnd =
  { end: 'finish' } | { end: 'retry'; waitSeconds: number; counted: boolean } | { end: 'fail' };

/**
 * What the audit trail says of the work of `actStep`, and so what is kept of it. `done`,
 * which is also meant when nothing is said: the work wrote its events, and they are kept with
 * all that it wrote. With every other word all that the work wrote is undone, its locks are
 * let go, and the step ends without it: `refused` and `failed`, where the package writes the
 * one event, of the subject of the act; and `nothing`, where there is no event, because the
 * step found its work done or only goes back to wait.
 */
export type StepRecord = 'done' | 'refused' | 'failed' | 'nothing';

/** Why a step did not run, or why what it did was not kept. */
export type StepRefusal =
  'gone' | 'ended' | 'firm_closed' | 'person_stopped' | 'rights_gone' | 'changed';

export type StepResult<T> =
  { answer: 'finished' | 'job_done' | 'waits' | 'failed'; value: T } | { answer: StepRefusal };

/** A step that was taken, and the token of its lease. */
export interface Lease {
  step: string;
  token: Buffer;
}
export type LeaseAnswer = 'extended' | 'held' | 'ended' | 'gone';
export type StopAnswer = 'stopped' | 'removed' | 'not_stopped' | 'gone';

/**
 * A database with what a worker does beside it. No login may execute the functions behind
 * the three until the logins of the jobs exist: to any other they are "denied".
 *
 * A step is named as the database writes its identifier, and in any other form is a
 * "defect" before anything is sent. The opener, `extendLeases` and `stopJob` have no limit
 * of time on this side beyond those of the database, as the opener of a request has none.
 */
export interface StepDatabase extends Database {
  /**
   * Runs one transaction of a step, by its identifier and the token of its lease: opens the
   * scope of its job, runs the work, ends the step as the work says, and commits. What the
   * work wrote and the end of the step are so kept together or not at all. The value comes
   * back with the answer of the end.
   *
   * Every other answer stands alone, and nothing was kept. `gone`: the lease is not the
   * caller's, or is not any more; drop the step. `ended`, `firm_closed`, `person_stopped`
   * and `rights_gone`: call `stopJob`. `changed`: something changed while the step was
   * waited for; call again.
   *
   * A counted retry of the last failure that is allowed fails the step. `whenUsedUp` runs
   * before that, once, in the same transaction and with a handle of its own.
   *
   * Nothing is tried a second time here. Work that throws is undone, as in `inScope`, and
   * its error is thrown on. The step then keeps its lease, and is taken again when that has
   * run out, which counts as a crash. A caller that wants a failure counted instead calls
   * again, with work that returns nothing but `{ end: 'retry', … }`.
   *
   * When the connection was lost before the commit was answered the error is "gone", and
   * nobody here knows whether the step has ended. Its lease does: the next call answers
   * `gone` when it has, and runs the work when it has not.
   *
   * The limit of a work (`workLimit`) is one for the work, `whenUsedUp` and the end.
   */
  inStep: <T>(
    step: string,
    token: Buffer,
    work: (tx: StepTransaction) => Promise<{ value: T } & StepEnd>,
    whenUsedUp?: (tx: StepTransaction) => Promise<void>,
  ) => Promise<StepResult<T>>;
  /**
   * `inStep` for a step that changes something. Only with an event of the outcome `done` is
   * kept what the work wrote; that event, the effect and the end of the step are kept
   * together or not at all. `act` is what the events have in common, or a function
   * that says it from what the opener read, called before the work; when it throws it is as
   * if the work had.
   *
   * The work writes its events with `audit`, and at least one, or says otherwise with
   * `recorded`. The two have to agree with the end, or it is a "defect" and nothing is kept:
   * `done` goes with `finish` and `retry`, `refused` with `fail`, `failed` with `fail` and
   * `retry`, and `nothing` with each. With every one but `done` the work has written none,
   * and whatever else it wrote is undone before the package writes its event and the step
   * ends. The value comes back all the same.
   *
   * What `whenUsedUp` wrote is kept, whatever is recorded of the work. When it ran there has
   * to be an event, its own or one before it.
   *
   * An error that the work throws leaves no event, unlike that of an act: the step is still
   * the caller's, who says in a next call how it ends and what is recorded of it.
   */
  actStep: <T>(
    step: string,
    token: Buffer,
    act: Act | ((principal: StepPrincipal) => Act),
    work: (
      tx: ActStepTransaction,
    ) => Promise<{ value: T } & StepEnd & { recorded?: StepRecord | undefined }>,
    whenUsedUp?: (tx: ActStepTransaction) => Promise<void>,
  ) => Promise<StepResult<T>>;
  /**
   * Keeps up to 200 leases for their holder, and says of each what became of it, in the
   * order they were given. `held`: the step's own transaction has it.
   *
   * One token that is not of 32 bytes fails the whole call: a "defect", and no lease is
   * extended. Any error of the database ends the connection of the call.
   */
  extendLeases: (leases: readonly Lease[]) => Promise<{ step: string; answer: LeaseAnswer }[]>;
  /**
   * Stops the job of a step whose opener refused it. `not_stopped`: the step would open
   * now. `removed`: the job had ended before, and only its steps went.
   */
  stopJob: (step: string, token: Buffer) => Promise<StopAnswer>;
}

/** The statements of a step. The token is a value of each, and never a part of its text. */
export const opener = 'SELECT * FROM platform.scope_begin_step($1, $2)';
export const finishes = 'SELECT queue.step_finish($1, $2) AS answer';
export const retries = 'SELECT queue.step_retry($1, $2, $3, $4) AS answer';
export const fails = 'SELECT queue.step_fail($1, $2) AS answer';
export const stops = 'SELECT queue.job_stop($1, $2) AS answer';
export const extensions = 'SELECT * FROM queue.extend($1::uuid[], $2::bytea[])';

/**
 * Whether a text is an identifier as the database writes one: 36 characters, in lower case
 * and with hyphens. Any other form is refused, and not made right: a step's identifier
 * comes from the database.
 */
export const isStepId = (step: string): boolean =>
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(step);

/**
 * Runs a call with copies of the tokens it was given, which the caller, or the work, may
 * change or clear meanwhile. They are copied before anything is waited for, each into memory
 * of its own and not into the pool that the buffers of a process share, and are cleared when
 * the call is over. The copies that the driver makes to send them are not, and remain until
 * their memory is used again.
 */
export async function withTokens<T>(
  given: readonly Buffer[],
  call: (tokens: readonly Buffer[]) => Promise<T>,
): Promise<T> {
  const tokens = given.map((token) => {
    const own = Buffer.alloc(token.length);
    own.set(token);
    return own;
  });
  try {
    return await call(tokens);
  } finally {
    for (const token of tokens) token.fill(0);
  }
}

/** What the opener answers. `changed` is not among them: that is an error of it. */
export const openings = [
  'opened',
  'gone',
  'ended',
  'firm_closed',
  'person_stopped',
  'rights_gone',
] as const;

/** The most leases that one call extends. */
export const mostLeases = 200;

/** The one answer in a row of the database, which has to be one that is known. */
export function answerOf<Answer extends string>(row: unknown, known: readonly Answer[]): Answer {
  const { answer } = (row ?? {}) as { answer?: unknown };
  const found = known.find((one) => one === answer);
  if (found === undefined) throw new DatabaseError('defect');
  return found;
}

/** How the work said that its step ends, or a defect. What it returned is not trusted. */
export function endOf(returned: unknown): StepEnd {
  const { end, waitSeconds, counted } = (returned ?? {}) as Record<string, unknown>;
  if (end === 'finish' || end === 'fail') return { end };
  if (
    end === 'retry' &&
    typeof waitSeconds === 'number' &&
    Number.isInteger(waitSeconds) &&
    waitSeconds >= 0 &&
    waitSeconds <= 86_400 &&
    typeof counted === 'boolean'
  ) {
    return { end, waitSeconds, counted };
  }
  throw new DatabaseError('defect');
}

/** The ends that go with what is recorded. */
const endsWith: Record<StepRecord, readonly StepEnd['end'][]> = {
  done: ['finish', 'retry'],
  refused: ['fail'],
  failed: ['fail', 'retry'],
  nothing: ['finish', 'retry', 'fail'],
};

/** What the work said is recorded, or a defect when its end or its events say otherwise. */
export function recordOf(returned: unknown, { end }: StepEnd, events: number): StepRecord {
  const { recorded = 'done' } = returned as { recorded?: unknown };
  for (const known of ['done', 'refused', 'failed', 'nothing'] as const) {
    if (known !== recorded) continue;
    if (endsWith[known].includes(end) && events > 0 === (known === 'done')) return known;
  }
  throw new DatabaseError('defect');
}

interface OpenedRow {
  step_id: string;
  job_id: string;
  kind: string;
  subject_kind: string;
  subject_id: string;
  purpose: string;
  account_id: string;
  firm_id: string;
  firm_state: string;
  restricted_administration: boolean;
  every_practice: boolean;
  practices: string[];
  permissions: string[];
  marks: string[];
}

export function stepPrincipalOf(opened: unknown): StepPrincipal {
  const row = opened as OpenedRow;
  return {
    stepId: row.step_id,
    jobId: row.job_id,
    kind: row.kind,
    subject: { kind: row.subject_kind, id: row.subject_id },
    purpose: row.purpose,
    accountId: row.account_id,
    firmId: row.firm_id,
    firmState: row.firm_state,
    restrictedAdministration: row.restricted_administration,
    everyPractice: row.every_practice,
    practices: row.practices,
    permissions: row.permissions.map((name, index) => ({ name, mark: row.marks[index] ?? '' })),
  };
}
