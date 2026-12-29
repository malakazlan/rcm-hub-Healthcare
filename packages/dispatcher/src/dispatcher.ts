/**
 * The one way a function of the product is run, for every caller. The steps are in one
 * order, and the handler is called in one place, after `authorize` in the transaction of
 * the act. A change with the key of its client runs once, however often it is sent.
 * Whatever is thrown on the way comes to one word of the list of answers. What runs for a
 * step of a job, by the same check, is in `step.ts`.
 */
import { authorize } from '@rcm/authorize';
import type { Caller, Operation, Registry } from '@rcm/catalogue';
import type {
  ActTransaction,
  Database,
  DatabaseOptions,
  Opened,
  Origin,
  StepDatabase,
  Transaction,
} from '@rcm/data';
import type { Code, Fields, Logger } from '@rcm/logger';
import { claim, settle, unsettled, type Asked, type Made } from '@rcm/request-keys';
import { parse } from 'zod/v4/core';
import { contextOf, runAfter, type AfterCommit } from './context.ts';
import { copied, isKey, parsedBy, subjectOf, targetFrom } from './given.ts';
import { endingOf, NotAuthorized, RefusedWith, type RefusalAnswer } from './refusal.ts';
import { stepsOf, type StepCall, type StepOutcome } from './step.ts';

export interface Call {
  /** The name of an operation. */
  name: string;
  caller: Caller;
  /** The token of the session. */
  token: string;
  input: unknown;
  /** The client key of a change: a uuid in small letters. */
  key?: string;
  origin?: Origin;
}

export type Result =
  | { answer: 'ok'; output: unknown }
  /** Done by an earlier call with the same key: what it made, in place of its output. */
  | { answer: 'ok'; replayed: true; made: Made }
  /** `fields`, for `invalid_input` alone: where the input does not fit, never what it held. */
  | { answer: RefusalAnswer; fields?: string[] };

export interface DispatcherOptions {
  registry: Registry;
  database: Database;
  logger: Logger;
}

export interface Dispatcher {
  /** Runs one call. It never throws and never rejects. */
  dispatch: (call: Call) => Promise<Result>;
}

export interface StepDispatcherOptions extends DispatcherOptions {
  database: StepDatabase;
  /** From 0 to below 1: how much a step waits beyond the least. Default: `Math.random`. */
  random?: () => number;
}

/** A dispatcher on a database that runs steps too. */
export interface StepDispatcher extends Dispatcher {
  /** Runs the operation that the job of a step names, and ends the step. It never rejects. */
  dispatchStep: (call: StepCall) => Promise<StepOutcome>;
}

/** The `onUnrecorded` of the database: tells the log of an act whose event is missing. */
export const unrecordedTo =
  (logger: Logger): NonNullable<DatabaseOptions['onUnrecorded']> =>
  ({ action, reason }) => {
    logger.error('operation.unrecorded', reason, { op: action });
  };

export function dispatcher(options: StepDispatcherOptions): StepDispatcher;
export function dispatcher(options: DispatcherOptions): Dispatcher;
export function dispatcher(
  options: DispatcherOptions | StepDispatcherOptions,
): Dispatcher | StepDispatcher {
  const { registry, database, logger } = options;

  /** One line, of names only. A log that fails changes no answer. */
  function told(code: Code, fields: Fields, thrown?: { error: unknown }): void {
    try {
      if (thrown === undefined) logger.warn(code, fields);
      else logger.error(code, thrown.error, fields);
    } catch {
      // The line is lost and the call is not.
    }
  }

  /** Logs what a call came to, and gives its answer. */
  function ended(error: unknown, op?: string): Result {
    const { answer, code, reason } = endingOf(error);
    const fields = { ...(op !== undefined && { op }), answer };
    // A refusal is an answer, not an error of ours, whoever gave it.
    if (code === 'operation.refused') told(code, { ...fields, ...(reason && { reason }) });
    else told(code, fields, { error });
    return { answer };
  }

  /**
   * An answer that comes before the act is opened and says something of the operations. Of
   * those who come with a session, only one who has it is given it: a token that anybody
   * made up would else tell which operations there are, and what they take.
   */
  async function toHolder(
    { caller, token }: Pick<Call, 'caller' | 'token'>,
    early: Result,
    op?: string,
  ): Promise<Result> {
    if (caller !== 'session') return early;
    try {
      const { opened } = await database.inScope(token, () => Promise.resolve());
      return opened ? early : { answer: 'signed_out' };
    } catch (error) {
      return ended(error, op);
    }
  }

  async function dispatch(call: Call): Promise<Result> {
    let entry: Operation | undefined;
    let run: () => Promise<Opened<Result>>;
    /** What the handler left for after the commit, each time it runs. */
    let after: AfterCommit[] = [];
    try {
      // Read once, before anything else: nothing that is changed later is used.
      const { name, caller, token, key, origin } = call;
      const whose = { caller, token };
      const input = copied(call.input);
      const from = origin && Object.freeze({ ...origin });

      // By a text alone: another value could be turned into the name of an entry.
      const found = typeof name === 'string' ? registry.find(name) : undefined;
      if (!found?.callers.includes(caller)) {
        return await toHolder(whose, { answer: 'not_found' });
      }
      entry = found;

      const parsed = parsedBy(found.input, input);
      if ('fields' in parsed) {
        return await toHolder(
          whose,
          { answer: 'invalid_input', fields: parsed.fields },
          found.name,
        );
      }
      /** The change its key stands for. A read has none: a key that comes is not looked at. */
      let asked: Asked | null = null;
      if (found.idempotency === 'client_key') {
        if (!isKey(key)) {
          const result = await toHolder(whose, { answer: 'key_missing' }, found.name);
          if (result.answer === 'key_missing') {
            told('operation.refused', { op: found.name, answer: 'key_missing' });
          }
          return result;
        }
        asked = { operation: found.name, key, input: parsed.value };
      } else if (found.idempotency !== 'none') {
        throw new Error('nothing checks a key of this kind yet, so what asks for one does not run');
      }
      /** The input as it was parsed, for each that takes it: none sees a change of another. */
      const given = (): unknown => structuredClone(parsed.value);
      const target = targetFrom(found.target(given()));

      const work = async (tx: Transaction | ActTransaction): Promise<Result> => {
        const declared: (Made | null)[] = [];
        after = [];
        const context = contextOf(tx, asked && declared, after);
        const subject = context.principal;
        const verdict = authorize({ registry, operation: found, caller, subject, target });
        if (!verdict.allowed) throw new NotAuthorized(verdict);
        // Only now: who may not do the act learns nothing from the key.
        const claimed = asked && (await claim(tx, asked));
        if (claimed?.is === 'reused') throw new RefusedWith('key_reused');
        if (claimed?.is === 'running') throw new RefusedWith('in_progress');
        if (claimed?.is === 'done') {
          if (claimed.outcome !== 'ok') throw new Error('nothing writes this outcome of a key');
          if ('action' in found.audit) {
            await context.audit({ ...subjectOf(target), detail: { replay: true } });
          }
          return { answer: 'ok', replayed: true, made: claimed.made };
        }
        const value = await found.handler(given(), context);
        if (asked !== null) {
          const [made = {}, ...more] = declared;
          if (made === null || more.length > 0) {
            throw new Error('a change declares what it made once, in the right form');
          }
          await settle(tx, asked, { outcome: 'ok', made });
        }
        const output = parse(found.output, value);
        // Of a read too, which has no key to claim.
        if ((await unsettled(tx)) !== 0) {
          throw new Error('a key would be kept without its outcome');
        }
        return { answer: 'ok', output };
      };
      const { audit } = found;
      run =
        'action' in audit
          ? () =>
              database.act(
                token,
                { action: audit.action, subject: subjectOf(target), ...(from && { origin: from }) },
                work,
              )
          : () => database.inScope(token, work);
    } catch (error) {
      // Before anything was opened: a mistake of ours, whatever was thrown.
      told('operation.failed', { ...(entry && { op: entry.name }), answer: 'failed' }, { error });
      return { answer: 'failed' };
    }

    const { name: op } = entry;
    const once = async (): Promise<Result> => {
      let result: Result;
      try {
        result = resultOf(await run());
      } finally {
        Object.freeze(after);
      }
      await runAfter(after, (error) => {
        told('operation.after_commit', { op }, { error });
      });
      return result;
    };
    try {
      return await once();
    } catch (error) {
      // Only what changes nothing is run a second time, and there is no third.
      const isAgain = entry.kind === 'read' && endingOf(error).code === 'operation.deadlock';
      if (!isAgain) return ended(error, entry.name);
      told('operation.deadlock', { op: entry.name }, { error });
    }
    try {
      return await once();
    } catch (error) {
      return ended(error, entry.name);
    }
  }

  if (!isForSteps(options)) return { dispatch };
  const { random = Math.random } = options;
  return {
    dispatch,
    dispatchStep: stepsOf({ registry, database: options.database, random, told }),
  };
}

const isForSteps = (
  options: DispatcherOptions | StepDispatcherOptions,
): options is StepDispatcherOptions => 'actStep' in options.database;

const resultOf = (opened: Opened<Result>): Result =>
  opened.opened ? opened.value : { answer: 'signed_out' };
