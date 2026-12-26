/**
 * The one way a function of the product is run, for every caller. The steps are in one
 * order, and the handler is called in one place, after `authorize` in the transaction of
 * the act. Whatever is thrown on the way comes to one word of the list of answers.
 */
import { authorize } from '@rcm/authorize';
import type { Caller, Operation, Registry } from '@rcm/catalogue';
import type {
  ActTransaction,
  Database,
  DatabaseOptions,
  Opened,
  Origin,
  Transaction,
} from '@rcm/data';
import type { Code, Fields, Logger } from '@rcm/logger';
import { parse } from 'zod/v4/core';
import { contextOf } from './context.ts';
import { copied, isKey, parsedBy, subjectOf, targetFrom } from './given.ts';
import { endingOf, NotAuthorized, type RefusalAnswer } from './refusal.ts';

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

/** The `onUnrecorded` of the database: tells the log of an act whose event is missing. */
export const unrecordedTo =
  (logger: Logger): NonNullable<DatabaseOptions['onUnrecorded']> =>
  ({ action, reason }) => {
    logger.error('operation.unrecorded', reason, { op: action });
  };

export function dispatcher({ registry, database, logger }: DispatcherOptions): Dispatcher {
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
  function ended(error: unknown, op: string): Result {
    const { answer, code, reason } = endingOf(error);
    const fields = { op, answer };
    // A refusal is an answer, not an error of ours, whoever gave it.
    if (code === 'operation.refused') told(code, { ...fields, ...(reason && { reason }) });
    else told(code, fields, { error });
    return { answer };
  }

  async function dispatch(call: Call): Promise<Result> {
    let entry: Operation | undefined;
    let run: () => Promise<Opened<unknown>>;
    try {
      // Read once, before anything else: nothing that is changed later is used.
      const { name, caller, token, key, origin } = call;
      const input = copied(call.input);
      const from = origin && Object.freeze({ ...origin });

      // By a text alone: another value could be turned into the name of an entry.
      const found = typeof name === 'string' ? registry.find(name) : undefined;
      if (!found?.callers.includes(caller)) return { answer: 'not_found' };
      entry = found;

      const parsed = parsedBy(found.input, input);
      if ('fields' in parsed) return { answer: 'invalid_input', fields: parsed.fields };
      if (found.idempotency === 'client_key' && !isKey(key)) {
        told('operation.refused', { op: found.name, answer: 'key_missing' });
        return { answer: 'key_missing' };
      }
      if (found.idempotency !== 'client_key' && found.idempotency !== 'none') {
        throw new Error('nothing checks a key of this kind yet, so what asks for one does not run');
      }
      /** The input as it was parsed, for each that takes it: none sees a change of another. */
      const given = (): unknown => structuredClone(parsed.value);
      const target = targetFrom(found.target(given()));

      const work = async (tx: Transaction | ActTransaction): Promise<unknown> => {
        const context = contextOf(tx);
        const subject = context.principal;
        const verdict = authorize({ registry, operation: found, caller, subject, target });
        if (!verdict.allowed) throw new NotAuthorized(verdict);
        return parse(found.output, await found.handler(given(), context));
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

    try {
      return resultOf(await run());
    } catch (error) {
      // Only what changes nothing is run a second time, and there is no third.
      const isAgain = entry.kind === 'read' && endingOf(error).code === 'operation.deadlock';
      if (!isAgain) return ended(error, entry.name);
      told('operation.deadlock', { op: entry.name }, { error });
    }
    try {
      return resultOf(await run());
    } catch (error) {
      return ended(error, entry.name);
    }
  }

  return { dispatch };
}

const resultOf = (opened: Opened<unknown>): Result =>
  opened.opened ? { answer: 'ok', output: opened.value } : { answer: 'signed_out' };
