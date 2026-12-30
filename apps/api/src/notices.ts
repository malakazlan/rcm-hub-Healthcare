import { raiseNotice } from '@rcm/notice-store';
import type { HandlerContext } from '@rcm/dispatcher';

/**
 * The kinds of notice that each operation raises. The acts that somebody has to be told of are
 * listed in the test, which fails when one of them raises none. A change of a role or of a
 * practice assignment tells the other administrators by its own kind, and not by NT-04 too.
 */
export const raisedBy = {
  'user.sessions.end': ['NT-02', 'NT-04'],
  'practice.assign': ['NT-09'],
  'practice.unassign': ['NT-09'],
  'user.role.give': ['NT-09'],
  'user.role.end': ['NT-09'],
} as const satisfies Record<string, readonly string[]>;

/** Tells whoever has to know of an act of the operation on the account of a user. */
export async function tellOfUser(
  operation: keyof typeof raisedBy,
  { query }: Pick<HandlerContext, 'query'>,
  /** The account, and the audit event of the act. */
  { account, event }: { account: string; event: string },
): Promise<void> {
  for (const kind of raisedBy[operation]) {
    await raiseNotice({ query }, { kind, subject: { type: 'account', id: account }, event });
  }
}
