import type { ActTransaction, AuditEvent, Principal, StepPrincipal, Transaction } from '@rcm/data';
import { madeOf, type Made } from '@rcm/request-keys';

/** What is known of a person who calls and of one whose job runs alike. */
type Shared =
  | 'accountId'
  | 'firmId'
  | 'firmState'
  | 'restrictedAdministration'
  | 'everyPractice'
  | 'practices'
  | 'permissions';

/** For whom a handler works, as the database said it. Frozen in depth. */
interface Whom {
  /** The person who calls, or who started the job of the step. */
  principal: Pick<StepPrincipal, Shared>;
  /** What the call of a session has beyond that. A step has none of it. */
  session?: Omit<Principal, Shared>;
  /** The step that calls. It is there for a step alone. */
  step?: Omit<StepPrincipal, Shared>;
}

/** Work that waits for the commit of the transaction in which it was left. */
export type AfterCommit = () => Promise<void>;

/** All that a handler is given beside its input. It ends with the transaction. */
export interface HandlerContext extends Whom {
  query: Transaction['query'];
  takeLocks: Transaction['takeLocks'];
  /** Work that may fail alone, with a context of its own. */
  attempt: <T>(work: (context: HandlerContext) => Promise<T>) => Promise<T>;
  /** Writes the event of the act. It throws for an entry that declares no audit action. */
  audit: (event?: AuditEvent) => Promise<string>;
  /**
   * Declares what a change with a client key made, once: the identifiers and versions that
   * its caller gets who sends it again, as they are at the call. A second time or a wrong
   * form fails the act, and what an attempt declared is undone with it. It throws for an
   * entry without a client key, and so for every step: a step has no caller who could send it
   * again, and that its work was done is said by the row that its handler locks and tests.
   */
  made: (values: Made) => void;
  /**
   * Leaves work that cannot be taken back, such as the removal of a file, for after the
   * commit: it runs in the order in which it was left, before the answer is given, and never
   * when the transaction, or the attempt in which it was left, is undone. An error of it is
   * logged and changes no answer. A process that ends in between never runs it.
   */
  afterCommit: (work: AfterCommit) => void;
}

const noAudit = (): never => {
  throw new Error('this operation declares no audit action, so it writes no event');
};

const noMade = (): never => {
  throw new Error('this operation has no key, so it declares nothing that it made');
};

/** A wrong form is thrown, and stays on the list: whoever hides the error fails the act too. */
function declare(declared: (Made | null)[], values: Made): void {
  let made: Made | null = null;
  try {
    made = madeOf(values);
  } finally {
    declared.push(made);
  }
}

/** The person of a principal, for the check and the handler alike, held in depth. */
function personOf(principal: Pick<StepPrincipal, Shared>): HandlerContext['principal'] {
  const { accountId, firmId, firmState, restrictedAdministration, everyPractice } = principal;
  const { practices, permissions } = principal;
  permissions.forEach((permission) => Object.freeze(permission));
  Object.freeze(permissions);
  Object.freeze(practices);
  return Object.freeze({
    accountId,
    firmId,
    firmState,
    restrictedAdministration,
    everyPractice,
    practices,
    permissions,
  });
}

function ofSession(principal: Principal): Whom {
  const { sessionId, abroadFirm, abroadPractices, lastAuthenticatedAt } = principal;
  const at = lastAuthenticatedAt.getTime();
  Object.freeze(abroadPractices);
  const session = Object.freeze({
    sessionId,
    abroadFirm,
    abroadPractices,
    // A date cannot be frozen: each reader gets one of its own.
    get lastAuthenticatedAt() {
      return new Date(at);
    },
  });
  return { principal: personOf(principal), session };
}

function ofStep(principal: StepPrincipal): Whom {
  const { stepId, jobId, kind, purpose } = principal;
  const subject = Object.freeze({ ...principal.subject });
  const step = Object.freeze({ stepId, jobId, kind, subject, purpose });
  return { principal: personOf(principal), step };
}

/** What a context is made of, for whomever it is and with an event or without. */
interface Handle extends Pick<Transaction, 'query' | 'takeLocks'> {
  audit?: ActTransaction['audit'];
  attempt: <T>(work: (tx: Handle) => Promise<T>) => Promise<T>;
}

interface Given {
  whom: Whom;
  /** Whether the entry declares an action, without which no event is written. */
  mayAudit: boolean;
  /** Takes what the handler declares as made, a wrong form as `null`. Null: it declares none. */
  declared: (Made | null)[] | null;
  /** Takes the work for after the commit. Frozen when the transaction has ended. */
  after: AfterCommit[];
}

/** What a handler sees of its transaction, and what it sees of an attempt inside it. */
function contextWith(tx: Handle, given: Given): HandlerContext {
  const { whom, mayAudit, declared, after } = given;
  return Object.freeze({
    ...whom,
    query: tx.query,
    takeLocks: tx.takeLocks,
    attempt: async (work) => {
      const inside: (Made | null)[] = [];
      const later: AfterCommit[] = [];
      try {
        const value = await tx.attempt((inner) =>
          work(contextWith(inner, { ...given, declared: declared && inside, after: later })),
        );
        declared?.push(...inside);
        after.push(...later);
        return value;
      } finally {
        Object.freeze(later);
      }
    },
    audit: mayAudit ? (tx.audit ?? noAudit) : noAudit,
    made:
      declared === null
        ? noMade
        : (values) => {
            declare(declared, values);
          },
    afterCommit: (work) => {
      after.push(work);
    },
  } satisfies HandlerContext);
}

/**
 * The context of a call by a session. Each thing that its handler declares as made is put on
 * the list, one of a wrong form as `null`; without a list it may declare none.
 */
export const contextOf = (
  tx: Transaction | ActTransaction,
  declared: (Made | null)[] | null,
  after: AfterCommit[],
): HandlerContext =>
  contextWith(tx, { whom: ofSession(tx.principal), mayAudit: true, declared, after });

/** The context of a step. The transaction of a step can always write an event: the entry says. */
export const stepContextOf = (
  tx: Handle & { principal: StepPrincipal },
  mayAudit: boolean,
  after: AfterCommit[],
): HandlerContext =>
  contextWith(tx, { whom: ofStep(tx.principal), mayAudit, declared: null, after });

/** Runs what was left for after a commit that was kept. It never rejects. */
export async function runAfter(
  after: readonly AfterCommit[],
  failed: (error: unknown) => void,
): Promise<void> {
  for (const work of after) {
    try {
      await work();
    } catch (error) {
      failed(error);
    }
  }
}
