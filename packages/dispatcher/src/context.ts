import type { ActTransaction, AuditEvent, Principal, Transaction } from '@rcm/data';
import type { Made } from '@rcm/request-keys';

/** All that a handler is given beside its input. It ends with the transaction. */
export interface HandlerContext {
  /** Who calls, as the database said it. Frozen in depth. */
  principal: Principal;
  query: Transaction['query'];
  takeLocks: Transaction['takeLocks'];
  /** Work that may fail alone, with a context of its own. */
  attempt: <T>(work: (context: HandlerContext) => Promise<T>) => Promise<T>;
  /** Writes the event of the act. It throws for an entry that declares no audit action. */
  audit: (event?: AuditEvent) => Promise<string>;
  /**
   * Declares what a change with a client key made, once: the identifiers and versions that
   * its caller gets who sends it again. A second time fails the act, and what an attempt
   * declared is undone with it. It throws for an entry without a client key.
   */
  made: (values: Made) => void;
}

const noAudit = (): never => {
  throw new Error('this operation declares no audit action, so it writes no event');
};

const noMade = (): never => {
  throw new Error('this operation has no key, so it declares nothing that it made');
};

const isAct = (tx: Transaction | ActTransaction): tx is ActTransaction => 'audit' in tx;

/** The principal as the database gave it, for the check and the handler alike, held in depth. */
function held(principal: Principal): Principal {
  const at = principal.lastAuthenticatedAt.getTime();
  principal.permissions.forEach((permission) => Object.freeze(permission));
  for (const list of [principal.permissions, principal.practices, principal.abroadPractices]) {
    Object.freeze(list);
  }
  return Object.freeze({
    ...principal,
    // A date cannot be frozen: each reader gets one of its own.
    get lastAuthenticatedAt() {
      return new Date(at);
    },
  });
}

/**
 * What a handler sees of its transaction, and what it sees of an attempt inside it. Each
 * thing it declares as made is put on the list; without a list it may declare none.
 */
export function contextOf(
  tx: Transaction | ActTransaction,
  declared: Made[] | null,
  principal = held(tx.principal),
): HandlerContext {
  return Object.freeze({
    principal,
    query: tx.query,
    takeLocks: tx.takeLocks,
    attempt: async (work) => {
      const inside: Made[] = [];
      const value = await tx.attempt((inner: Transaction) =>
        work(contextOf(inner, declared && inside, principal)),
      );
      declared?.push(...inside);
      return value;
    },
    audit: isAct(tx) ? tx.audit : noAudit,
    made: declared === null ? noMade : (values) => void declared.push(values),
  } satisfies HandlerContext);
}
