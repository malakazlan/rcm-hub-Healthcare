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
import { stepContextOf } from './context.ts';
import { copied, parsedBy, subjectOf, targetFrom } from './given.ts';
import {
  endingOf,
  kindOf,
  NotAuthorized,
  retryOf,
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
  | { not: Exclude<FailedFor, 'used_up'>; answer: RefusalAnswer; reason?: Reason };

/** What the first transaction learned, for the second and for the log. */
interface Known {
  fields: Fields;
  /** The code of the action, for an operation that is there and that declares one. */
  action?: string;
  subject: NonNullable<Act['subject']>;
  /** Whether the work is over, after which a lost connection can be a commit that was kept. */
  isWorked: boolean;
}

/** How a work ends, with the outcome that it comes to when its step does end so. */
type Ended = { value: StepOutcome } & StepEnd & { recorded: StepRecord };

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
  function planOf(principal: StepPrincipal, known: Known): Plan {
    const { purpose, jobId, subject } = principal;
    known.fields = { op: purpose, job: jobId };
    const run = registry.find(purpose);
    if (run === undefined) {
      return { not: 'no_operation', answer: 'not_found', reason: 'unknown_operation' };
    }
    if ('action' in run.audit) known.action = run.audit.action;
    if (!run.callers.includes('job')) {
      return { not: 'refused', answer: 'not_found', reason: 'caller' };
    }
    const { kind, id } = subject;
    const parsed = parsedBy(run.input, copied({ subject: { kind, id } }));
    if ('fields' in parsed) return { not: 'bad_input', answer: 'invalid_input' };
    const target = targetFrom(run.target(structuredClone(parsed.value)));
    known.subject = subjectOf(target);
    return { run, input: parsed.value, target };
  }

  /** What the audit trail says of a work: nothing, of an operation that declares no action. */
  const inTrail = ({ action }: Known, recorded: StepRecord): StepRecord =>
    action === undefined ? 'nothing' : recorded;

  /** A step that has failed for good, for a reason that no waiting mends. */
  const failed = (known: Known, because: FailedFor, recorded: StepRecord): Ended => ({
    value: { outcome: 'failed', because },
    end: 'fail',
    recorded: inTrail(known, recorded),
  });

  /** The work of a step: what its plan says, once it is authorized. */
  async function workOf(plan: Plan, known: Known, tx: ActStepTransaction): Promise<Ended> {
    if ('not' in plan) {
      const { not, ...fields } = plan;
      told('operation.refused', { ...known.fields, ...fields });
      return failed(known, not, not === 'refused' ? 'refused' : 'failed');
    }
    const { run, input, target } = plan;
    try {
      // An attempt, so that a refusal takes back an event and a failed statement too.
      await tx.attempt(async (inner) => {
        const context = stepContextOf(inner, known.action !== undefined);
        const subject = context.principal;
        const verdict = authorize({ registry, operation: run, caller: 'job', subject, target });
        if (!verdict.allowed) throw new NotAuthorized(verdict);
        parse(run.output, await run.handler(structuredClone(input), context));
      });
    } catch (error) {
      const { answer, code, reason } = endingOf(error);
      if (code !== 'operation.refused') throw error;
      told(code, { ...known.fields, answer, ...(reason && { reason }) });
      if (answer !== 'firm_state') return failed(known, 'refused', 'refused');
      return {
        value: { outcome: 'waits', because: answer },
        ...{ end: 'retry', waitSeconds: waitForFirm, counted: false },
        recorded: 'nothing',
      };
    }
    return { value: { outcome: 'finished' }, end: 'finish', recorded: inTrail(known, 'done') };
  }

  /** The step back to its queue, or failed when that was the last failure that is allowed. */
  function sentBack(
    { step, token }: StepCall,
    { action, subject }: Known,
    { because, counted }: Retry,
  ): Promise<StepResult<StepOutcome>> {
    const { least, more } = waitForNext;
    const waitSeconds = least + Math.floor(random() * (more + 1));
    const value: StepOutcome = { outcome: 'waits', because };
    const back = { value, end: 'retry', waitSeconds, counted } as const;
    if (action === undefined) return database.inStep(step, token, () => Promise.resolve(back));
    const recorded = because === 'failed' ? 'failed' : 'nothing';
    return database.actStep(
      step,
      token,
      { action, subject },
      () => Promise.resolve({ ...back, recorded }),
      async (tx) => {
        try {
          await tx.attempt((inner) => inner.audit(subject));
        } catch {
          // What the work was about can be outside its scope: then without it.
          await tx.audit();
        }
      },
    );
  }

  /** What a transaction came to, for the caller. */
  async function outcomeOf(
    { step, token }: StepCall,
    result: StepResult<StepOutcome>,
  ): Promise<StepOutcome> {
    switch (result.answer) {
      case 'finished':
      case 'job_done':
      case 'gone':
        return { outcome: result.answer };
      case 'waits':
        return result.value;
      case 'failed':
        // It was to wait, and this was its last failure.
        return result.value.outcome === 'waits'
          ? { outcome: 'failed', because: 'used_up' }
          : result.value;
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
  function worked({ step, token }: StepCall, known: Known): Promise<StepResult<StepOutcome>> {
    let plan: Plan;
    return database.actStep(
      step,
      token,
      (principal) => {
        plan = planOf(principal, known);
        return { action: known.action ?? noAction, subject: known.subject };
      },
      async (tx) => {
        const ended = await workOf(plan, known, tx);
        known.isWorked = true;
        return ended;
      },
    );
  }

  const failing = (known: Known, error: unknown): void => {
    const { answer, code } = endingOf(error);
    told(code, { ...known.fields, answer }, { error });
  };

  return async (given) => {
    const known: Known = { fields: {}, subject: {}, isWorked: false };
    try {
      const { step, token } = given;
      const call = { step, token };
      let result;
      try {
        result = await onceMore(() => worked(call, known));
      } catch (error) {
        if (known.isWorked && kindOf(error) === 'gone') {
          // Its commit may have been kept: a failure that is recorded now could be a lie.
          told('operation.unrecorded', { ...known.fields, answer: 'failed' }, { error });
          return { outcome: 'unknown' };
        }
        failing(known, error);
        const retry = retryOf(error);
        result = await onceMore(() => sentBack(call, known, retry));
      }
      return await outcomeOf(call, result);
    } catch (error) {
      failing(known, error);
      return { outcome: 'unknown' };
    }
  };
}

/** What changed while a step was opened is asked for again, at once and once. */
async function onceMore(
  run: () => Promise<StepResult<StepOutcome>>,
): Promise<StepResult<StepOutcome>> {
  const result = await run();
  return result.answer === 'changed' ? run() : result;
}
