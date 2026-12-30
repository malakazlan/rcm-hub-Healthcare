/**
 * The operation of a step: the one that the purpose of its job names, run for the person of
 * the job with the rights of now. What it did, its event and the end of its step are kept
 * together or not at all. A failure is recorded in a second transaction, because the first is
 * gone, and there is no third.
 */
import { authorize, type Reason } from '@rcm/authorize';
import type { Operation, Registry, Target } from '@rcm/catalogue';
import type {
  Act,
  ActStepTransaction,
  StepDatabase,
  StepEnd,
  StepPrincipal,
  StepRecord,
  StepResult,
} from '@rcm/data';
import type { Code, Fields } from '@rcm/logger';
import { parse } from 'zod/v4/core';
import { runAfter, stepContextOf, type AfterCommit } from './context.ts';
import { copied, parsedBy, subjectOf, targetFrom } from './given.ts';
import {
  endingOf,
  kindOf,
  NotAuthorized,
  retryOf,
  type HandlerReason,
  type RefusalAnswer,
  type Retry,
} from './refusal.ts';

/** A step that was taken, by its identifier and the token of its lease. */
export interface StepCall {
  step: string;
  token: Buffer;
}

type FailedFor = 'refused' | 'used_up' | 'no_operation' | 'bad_input';

/** What became of a step: all that a worker needs to know. */
export type StepOutcome =
  /** The work was done. `job_done`: it was the last of its job. */
  | { outcome: 'finished' | 'job_done' }
  /** The step is due again later. */
  | { outcome: 'waits'; because: 'firm_state' | Retry['because'] }
  /** The step has failed for good, and its job with it. */
  | { outcome: 'failed'; because: FailedFor }
  /** The step may run no more: what was answered when its job was to be stopped. */
  | { outcome: 'stopped' | 'removed' | 'not_stopped' }
  /** The lease is not the caller's, or is not any more. */
  | { outcome: 'gone' }
  /** Something changed twice while the step was opened. Its lease runs out. */
  | { outcome: 'again' }
  /** Nobody here knows whether the step has ended. Its lease does. */
  | { outcome: 'unknown' };

export interface StepsOptions {
  registry: Registry;
  database: StepDatabase;
  random: () => number;
  /** Writes one line of the log, and never throws. */
  told: (code: Code, fields: Fields, thrown?: { error: unknown }) => void;
}

/** What the job of a step comes to before it is worked on. */
type Plan =
  | { run: Operation; input: unknown; target: Target }
  /** With what the log says of it. */
  | { not: Exclude<FailedFor, 'used_up'>; answer: RefusalAnswer; reason?: Reason | HandlerReason };

/** What is known of a step by now, for its second transaction and for the log. */
interface Known {
  /** Whether the first transaction came past the opener. Before that nothing of the step ran. */
  isOpened: boolean;
  fields: Fields;
  /** The code of the action. Null: there is none to write. Left out: not looked up yet. */
  action?: string | null;
  subject: NonNullable<Act['subject']>;
  /** Whether the work is over, after which a lost connection can be a commit that was kept. */
  isWorked: boolean;
}

/** What a work comes to when its step does end so. */
interface Value {
  outcome: StepOutcome;
  /** What the log says of a refusal, once it stands. */
  refusal?: Fields;
}
type Ended = { value: Value } & StepEnd & { recorded: StepRecord };
type Result = StepResult<Value>;

/** How long a step waits for a firm that is suspended: it may come back. */
const waitForFirm = 900;
/** How long it waits after a failure at the least, and how much of it is left to chance. */
const waitForNext = { least: 60, more: 30 };

/** Said to the package, which asks for an action, where no event is written. It is no code. */
const noAction = 'no action';

export function stepsOf({
  registry,
  database,
  random,
  told,
}: StepsOptions): (call: StepCall) => Promise<StepOutcome> {
  /** By the name alone, which is only looked up. A later release may know more or fewer. */
  function operationOf({ purpose, jobId }: StepPrincipal, known: Known): Operation | undefined {
    known.fields = { op: purpose, job: jobId };
    const run = registry.find(purpose);
    known.action = run && 'action' in run.audit ? run.audit.action : null;
    return run;
  }

  /** The act of a transaction, once the operation was looked up. */
  const actOf = ({ action, subject }: Known): Act => ({ action: action ?? noAction, subject });

  function planOf(principal: StepPrincipal, known: Known): Plan {
    const run = operationOf(principal, known);
    if (run === undefined) {
      return { not: 'no_operation', answer: 'not_found', reason: 'unknown_operation' };
    }
    if (!run.callers.includes('job')) {
      return { not: 'refused', answer: 'not_found', reason: 'caller' };
    }
    const { kind, id } = principal.subject;
    const parsed = parsedBy(run.input, copied({ subject: { kind, id } }));
    if ('fields' in parsed) return { not: 'bad_input', answer: 'invalid_input' };
    const target = targetFrom(run.target(structuredClone(parsed.value)));
    known.subject = subjectOf(target);
    return { run, input: parsed.value, target };
  }

  /** What the audit trail says of a work: nothing, of an operation that declares no action. */
  const inTrail = ({ action }: Known, recorded: StepRecord): StepRecord =>
    typeof action === 'string' ? recorded : 'nothing';

  /** A step that has failed for good, for a reason that no waiting mends. */
  const failed = (
    known: Known,
    because: FailedFor,
    recorded: StepRecord,
    refusal: Fields,
  ): Ended => ({
    value: { outcome: { outcome: 'failed', because }, refusal },
    end: 'fail',
    recorded: inTrail(known, recorded),
  });

  /** The work of a step: what its plan says, once it is authorized. */
  async function workOf(
    plan: Plan,
    known: Known,
    tx: ActStepTransaction,
    after: AfterCommit[],
  ): Promise<Ended> {
    if ('not' in plan) {
      const { not, ...fields } = plan;
      return failed(known, not, not === 'refused' ? 'refused' : 'failed', fields);
    }
    const { run, input, target } = plan;
    try {
      // An attempt, so that a refusal takes back an event and a failed statement too.
      await tx.attempt(async (inner) => {
        const context = stepContextOf(inner, typeof known.action === 'string', after);
        const subject = context.principal;
        const verdict = authorize({ registry, operation: run, caller: 'job', subject, target });
        if (!verdict.allowed) throw new NotAuthorized(verdict);
        parse(run.output, await run.handler(structuredClone(input), context));
      });
    } catch (error) {
      const { answer, code, reason } = endingOf(error);
      if (code !== 'operation.refused') throw error;
      // Not told here: the limit of the work may have come, and then it is not what happened.
      const refusal = { answer, ...(reason && { reason }) };
      if (answer !== 'firm_state') return failed(known, 'refused', 'refused', refusal);
      return {
        value: { outcome: { outcome: 'waits', because: answer }, refusal },
        ...{ end: 'retry', waitSeconds: waitForFirm, counted: false },
        recorded: 'nothing',
      };
    }
    const value: Value = { outcome: { outcome: 'finished' } };
    return { value, end: 'finish', recorded: inTrail(known, 'done') };
  }

  /** The step back to its queue, or failed when that was the last failure that is allowed. */
  function sentBack(
    { step, token }: StepCall,
    known: Known,
    { because, counted }: Retry,
  ): Promise<Result> {
    const { least, more } = waitForNext;
    const waitSeconds = least + Math.floor(random() * (more + 1));
    const value: Value = { outcome: { outcome: 'waits', because } };
    const back = { value, end: 'retry', waitSeconds, counted } as const;
    if (known.action === null) return database.inStep(step, token, () => Promise.resolve(back));
    const recorded = because === 'failed' && counted ? 'failed' : 'nothing';
    return database.actStep(
      step,
      token,
      (principal) => {
        // The first may have ended before it knew.
        operationOf(principal, known);
        return actOf(known);
      },
      () => Promise.resolve({ ...back, recorded }),
      async (tx) => {
        try {
          await tx.attempt((inner) => inner.audit(known.subject));
        } catch (error) {
          // What the work was about can be outside its scope: then without it. A subject that is
          // wrong in another way is a mistake to be told.
          if (kindOf(error) !== 'denied') throw error;
          await tx.audit();
        }
      },
    );
  }

  /** What a transaction came to, for the caller. */
  async function outcomeOf({ step, token }: StepCall, result: Result): Promise<StepOutcome> {
    switch (result.answer) {
      case 'finished':
      case 'job_done':
      case 'gone':
        return { outcome: result.answer };
      case 'waits':
        return result.value.outcome;
      case 'failed': {
        const { outcome } = result.value;
        // It was to wait, and this was its last failure.
        return outcome.outcome === 'waits' ? { outcome: 'failed', because: 'used_up' } : outcome;
      }
      case 'changed':
        return { outcome: 'again' };
      case 'ended':
      case 'firm_closed':
      case 'person_stopped':
      case 'rights_gone':
        return { outcome: await database.stopJob(step, token) };
    }
  }

  /** The first transaction: opens the step, does its work and ends it. */
  async function worked({ step, token }: StepCall, known: Known): Promise<Result> {
    let plan: Plan;
    const after: AfterCommit[] = [];
    let result: Result;
    try {
      result = await database.actStep(
        step,
        token,
        (principal) => {
          known.isOpened = true;
          plan = planOf(principal, known);
          return actOf(known);
        },
        async (tx) => {
          const ended = await workOf(plan, known, tx, after);
          known.isWorked = true;
          return ended;
        },
      );
    } finally {
      Object.freeze(after);
    }
    if (result.answer === 'finished' || result.answer === 'job_done') {
      await runAfter(after, (error) => {
        told('operation.after_commit', known.fields, { error });
      });
    }
    return result;
  }

  const failing = (known: Known, error: unknown): void => {
    const { answer, code, reason } = endingOf(error);
    told(code, { ...known.fields, answer, ...(reason && { reason }) }, { error });
  };

  return async (given) => {
    const known: Known = { isOpened: false, fields: {}, subject: {}, isWorked: false };
    try {
      const { step, token } = given;
      const call = { step, token };
      let result;
      try {
        result = await onceMore(() => worked(call, known));
        const refusal = 'value' in result ? result.value.refusal : undefined;
        if (refusal) told('operation.refused', { ...known.fields, ...refusal });
      } catch (error) {
        if (known.isWorked && kindOf(error) === 'gone') {
          // Its commit may have been kept: a failure that is recorded now could be a lie.
          told('operation.unrecorded', { ...known.fields, answer: 'failed' }, { error });
          return { outcome: 'unknown' };
        }
        const { because, counted } = retryOf(error);
        // Before the step was opened the trouble is the platform's, and not a failure of the job.
        const retry = { because, counted: counted && known.isOpened };
        try {
          result = await onceMore(() => sentBack(call, known, retry));
        } finally {
          // Told now: the second transaction may be the first to know of which job it is.
          failing(known, error);
        }
      }
      return await outcomeOf(call, result);
    } catch (error) {
      failing(known, error);
      return { outcome: 'unknown' };
    }
  };
}

/** What changed while a step was opened is asked for again, at once and once. */
async function onceMore(run: () => Promise<Result>): Promise<Result> {
  const result = await run();
  return result.answer === 'changed' ? run() : result;
}
