import { defineAction, defineOperation, type Action, type Operation } from '@rcm/catalogue';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';
import * as z from 'zod';
import { tellOfUser } from './notices.ts';

/** The actions of the audit trail that the operations of sessions write. */
export const sessionActions: readonly Action[] = [
  defineAction({ code: 'session.signed_out', class: 'change', detailKeys: ['outcome', 'replay'] }),
  defineAction({
    code: 'session.ended_by_self',
    class: 'change',
    detailKeys: ['outcome', 'replay'],
  }),
  defineAction({ code: 'user.sessions.ended', class: 'change', detailKeys: ['count', 'replay'] }),
];

/** What is the same for each. Lists of their own: a registry freezes what it is given. */
const shared = () =>
  ({
    context: 'access',
    callers: ['session'],
    // A session is of the firm and of no practice.
    target: () => ({ firm: true }),
    freshness: 'none',
    proof: 'none',
    secondPerson: 'none',
    locks: [],
    tableUses: 'unbounded',
    access: [],
    ports: [],
    agentText: [],
    inverse: 'none',
    agent: 'never',
    limit: 'none',
  }) satisfies Partial<Operation>;

/** Those on the caller's own sessions run in every state of a firm that is open. */
const onOwnSessions = () =>
  ({
    ...shared(),
    permission: { none: 'own_session' },
    runsIn: ['setup', 'active', 'suspended_contract', 'suspended_security', 'leaving'],
  }) satisfies Partial<Operation>;

/** `already`: it had ended, by an act before this one or by a limit. */
const outcome = z.enum(['ended', 'already']);

/** The session to sign out of: that of the request, as the opener said, and never the input. */
function ofTheRequest({ session }: HandlerContext): string {
  if (session === undefined) throw new Error('only the call of a session has a session');
  return session.sessionId;
}

/**
 * Ends a session of the caller and writes the event of the act, whose subject it is. Whether it
 * was signed out of or ended from another one the database knows.
 */
async function endOwn(
  which: string,
  { audit, made, query }: HandlerContext,
): Promise<{ outcome: z.infer<typeof outcome> }> {
  const [row] = await query<{ answer: string }>('SELECT platform.session_end($1) AS answer', [
    which,
  ]);
  // One of somebody else and none are one answer.
  if (row?.answer === 'not_found') throw new RefusedWith('not_found');
  const ended = { outcome: outcome.parse(row?.answer) };
  await audit({ record: { type: 'session', id: which }, detail: ended });
  made({ session: which });
  return ended;
}

interface ListedSession {
  id: string;
  started_at: Date;
  last_activity_at: Date;
  last_authenticated_at: Date;
  sign_in_method: string | null;
  device_type: string | null;
  approximate_location: string | null;
  of_this_request: boolean;
}

/** What a person does with their sessions, and an administrator with those of a user (record 004). */
export const sessionOperations = (): readonly unknown[] => [
  defineOperation({
    ...onOwnSessions(),
    name: 'session.list_own',
    kind: 'read',
    activity: true,
    idempotency: 'none',
    input: z.strictObject({}),
    output: z.object({
      sessions: z.array(
        z.object({
          id: z.uuid(),
          started_at: z.iso.datetime(),
          last_activity_at: z.iso.datetime(),
          last_authenticated_at: z.iso.datetime(),
          // Null where it is not known.
          sign_in_method: z.string().nullable(),
          device_type: z.string().nullable(),
          approximate_location: z.string().nullable(),
          of_this_request: z.boolean(),
        }),
      ),
    }),
    audit: { none: 'own_session_read' },
    handler: async (_input, { query }: HandlerContext) => {
      const rows = await query<ListedSession>(
        `SELECT id, started_at, last_activity_at, last_authenticated_at, sign_in_method, device_type,
                approximate_location, of_this_request
           FROM platform.sessions_of_self()`,
      );
      return {
        sessions: rows.map((row) => ({
          ...row,
          started_at: row.started_at.toISOString(),
          last_activity_at: row.last_activity_at.toISOString(),
          last_authenticated_at: row.last_authenticated_at.toISOString(),
        })),
      };
    },
  }),
  defineOperation({
    ...onOwnSessions(),
    name: 'session.sign_out',
    kind: 'change',
    activity: false,
    idempotency: 'client_key',
    input: z.strictObject({}),
    output: z.object({ outcome }),
    audit: { action: 'session.signed_out' },
    handler: (_input, context: HandlerContext) => endOwn(ofTheRequest(context), context),
  }),
  defineOperation({
    ...onOwnSessions(),
    name: 'session.end_own',
    kind: 'change',
    activity: false,
    idempotency: 'client_key',
    // In small letters, as the database gives it: what the call made is told by it.
    input: z.strictObject({ session: z.uuid().toLowerCase() }),
    output: z.object({ outcome }),
    audit: { action: 'session.ended_by_self' },
    handler: ({ session }, context: HandlerContext) => endOwn(session, context),
  }),
  defineOperation({
    ...shared(),
    name: 'user.sessions.end',
    kind: 'change',
    permission: 'user.session.end',
    runsIn: ['setup', 'active', 'suspended_contract'],
    activity: true,
    idempotency: 'client_key',
    // Not `account`: no input names its caller, and this is another one's.
    input: z.strictObject({ user_account: z.uuid().toLowerCase() }),
    target: ({ user_account: id }) => ({ firm: true, records: [{ type: 'account', id }] }),
    output: z.object({ ended: z.int() }),
    audit: { action: 'user.sessions.ended' },
    handler: async ({ user_account: account }, { audit, made, query }: HandlerContext) => {
      const [row] = await query<{ ended: number | null }>(
        'SELECT platform.sessions_end_of($1) AS ended',
        [account],
      );
      if (row === undefined) throw new Error('the number is not told');
      // No user of the firm: one of another firm and none are one answer and one event.
      if (row.ended === null) throw new RefusedWith('not_found');
      const event = await audit({
        record: { type: 'account', id: account },
        detail: { count: row.ended },
      });
      // Where nothing ended there is nothing to tell.
      if (row.ended > 0) await tellOfUser('user.sessions.end', { query }, { account, event });
      made({ account });
      return { ended: row.ended };
    },
  }),
];
