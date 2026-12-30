import {
  defineAction,
  defineOperation,
  type Action,
  type Operation,
  type Target,
} from '@rcm/catalogue';
import { DatabaseError } from '@rcm/data';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';
import * as z from 'zod';

/** What an event of either says: the practice, or that it is about every one. */
const detailKeys = ['practice', 'all', 'changed', 'replay'];

/** The actions of the audit trail that the operations of access write. */
export const accessActions: readonly Action[] = [
  defineAction({ code: 'practice.assigned', class: 'change', detailKeys: [...detailKeys] }),
  defineAction({ code: 'practice.unassigned', class: 'change', detailKeys: [...detailKeys] }),
];

/** A user, and one practice or every one: the choice of every practice is said, never left out. */
const input = () =>
  z
    .strictObject({
      // Not `account`: no input names its caller, and this is another one's.
      user_account: z.uuid().toLowerCase(),
      practice: z.uuid().toLowerCase().optional(),
      all: z.literal(true).optional(),
    })
    .refine(({ practice, all }) => (practice === undefined) !== (all === undefined));
type Wanted = z.infer<ReturnType<typeof input>>;

const output = z.object({
  assignment: z.uuid(),
  /** Whether the call wrote it, or it stood so before. */
  changed: z.boolean(),
});

/** The function of the database for one practice, and that for every one. */
interface Functions {
  one: 'practice_assign' | 'practice_unassign';
  every: 'practices_assign_all' | 'practices_unassign_all';
}

/**
 * Asks the function of the database, which knows who may and what stands, and writes the event of
 * the act. The event names the practice among its further values: as the practice of the event
 * the trail takes one that the caller is assigned to alone, which an administrator need not be.
 */
async function write(
  { one, every }: Functions,
  { user_account: account, practice }: Wanted,
  { audit, made, query }: HandlerContext,
): Promise<z.infer<typeof output>> {
  const [text, values] =
    practice === undefined
      ? [`SELECT assignment, changed FROM platform.${every}($1)`, [account]]
      : [`SELECT assignment, changed FROM platform.${one}($1, $2)`, [account, practice]];
  const [row] = await query<{ assignment: string | null; changed: boolean }>(text, values).catch(
    (error: unknown) => {
      const isOwn = error instanceof DatabaseError && error.constraint === 'own_rights';
      throw isOwn ? new RefusedWith('refused', 'own_rights') : error;
    },
  );
  if (row === undefined) throw new Error('what stands is not told');
  const { assignment, changed } = row;
  // No user or no practice of the firm, or nothing to take away: one answer and one event.
  if (assignment === null) throw new RefusedWith('not_found');
  await audit({
    record: { type: 'account', id: account },
    detail: { ...(practice !== undefined && { practice }), all: practice === undefined, changed },
  });
  made({ assignment });
  return { assignment, changed };
}

/**
 * Who may see which practice is of the firm, whichever practice it is. The event of a refusal
 * names the user who was asked for.
 */
const target = ({ user_account: id }: Wanted): Target => ({
  firm: true,
  records: [{ type: 'account', id }],
});

/** What is the same for both. Lists of their own: a registry freezes what it is given. */
const shared = () =>
  ({
    context: 'access',
    kind: 'change',
    permission: 'practice.assign',
    callers: ['session'],
    // As the end of a user's sessions: not where the firm is held for its security, or leaves.
    runsIn: ['setup', 'active', 'suspended_contract'],
    activity: true,
    idempotency: 'client_key',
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

/** What an administrator does with who may see which practice (FR-P2-004). */
export const accessOperations = (): readonly unknown[] => [
  defineOperation({
    ...shared(),
    name: 'practice.assign',
    input: input(),
    target,
    output,
    audit: { action: 'practice.assigned' },
    handler: (wanted, context: HandlerContext) =>
      write({ one: 'practice_assign', every: 'practices_assign_all' }, wanted, context),
  }),
  defineOperation({
    ...shared(),
    name: 'practice.unassign',
    input: input(),
    target,
    output,
    audit: { action: 'practice.unassigned' },
    handler: (wanted, context: HandlerContext) =>
      write({ one: 'practice_unassign', every: 'practices_unassign_all' }, wanted, context),
  }),
];
