import {
  defineAction,
  defineOperation,
  type Action,
  type Operation,
  type Target,
} from '@rcm/catalogue';
import { DatabaseError } from '@rcm/data';
import { RefusedWith, type HandlerContext, type HandlerReason } from '@rcm/dispatcher';
import * as z from 'zod';
import { tellOfUser } from './notices.ts';

/** What an event of an assignment says: the practice, or that it is about every one. */
const detailKeys = ['practice', 'all', 'changed', 'replay'];
/** What an event of a role says. */
const ofRoles = ['role', 'changed', 'replay'];

/** The actions of the audit trail that the operations of access write. */
export const accessActions: readonly Action[] = [
  defineAction({ code: 'practice.assigned', class: 'change', detailKeys: [...detailKeys] }),
  defineAction({ code: 'practice.unassigned', class: 'change', detailKeys: [...detailKeys] }),
  defineAction({ code: 'user.role.given', class: 'change', detailKeys: [...ofRoles] }),
  defineAction({ code: 'user.role.ended', class: 'change', detailKeys: [...ofRoles] }),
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

/** Why a function of the database says no, by the name that its error carries. */
const reasons: ReadonlyMap<string | null, HandlerReason> = new Map(
  (['own_rights', 'second_person', 'last_administrators'] as const).map((one) => [one, one]),
);

/** The one row that a function of access answers with. Its no is a refusal with its reason. */
async function asked<Row extends object>(
  query: HandlerContext['query'],
  text: string,
  values: string[],
): Promise<Row> {
  const [row] = await query<Row>(text, values).catch((error: unknown) => {
    const why = error instanceof DatabaseError ? reasons.get(error.constraint) : undefined;
    throw why === undefined ? error : new RefusedWith('refused', why);
  });
  if (row === undefined) throw new Error('what stands is not told');
  return row;
}

/** An operation, and its functions of the database: for one practice, and for every one. */
interface Asked {
  operation: 'practice.assign' | 'practice.unassign';
  one: 'practice_assign' | 'practice_unassign';
  every: 'practices_assign_all' | 'practices_unassign_all';
}

/**
 * Asks the function of the database, which knows who may and what stands, writes the event of the
 * act, and tells the user and the other administrators of a change (FR-P2-081). The event names
 * the practice among its further values: as the practice of the event the trail takes one that the
 * caller is assigned to alone, which an administrator need not be.
 */
async function write(
  { operation, one, every }: Asked,
  { user_account: account, practice }: Wanted,
  { audit, made, query }: HandlerContext,
): Promise<z.infer<typeof output>> {
  const [text, values] =
    practice === undefined
      ? [`SELECT assignment, changed FROM platform.${every}($1)`, [account]]
      : [`SELECT assignment, changed FROM platform.${one}($1, $2)`, [account, practice]];
  const { assignment, changed } = await asked<{ assignment: string | null; changed: boolean }>(
    query,
    text,
    values,
  );
  // No user or no practice of the firm, or nothing to take away: one answer and one event.
  if (assignment === null) throw new RefusedWith('not_found');
  const event = await audit({
    record: { type: 'account', id: account },
    detail: { ...(practice !== undefined && { practice }), all: practice === undefined, changed },
  });
  if (changed) await tellOfUser(operation, { query }, { account, event });
  made({ assignment });
  return { assignment, changed };
}

/** A user, and the code of a role: that of no role is found out by the database. */
const roleInput = () =>
  z.strictObject({
    user_account: z.uuid().toLowerCase(),
    // Nor `role`: the caller has one too.
    user_role: z.string().regex(/^[a-z_]{1,40}$/),
  });

const roleOutput = z.object({
  role_grant: z.uuid(),
  /** Whether the call wrote it, or it stood so before. */
  changed: z.boolean(),
});

/** An operation on a role, and its function of the database. */
interface RoleAsked {
  operation: 'user.role.give' | 'user.role.end';
  name: 'role_give' | 'role_end';
}

/** As with a practice: the database knows who may and what stands, and a change is told of. */
async function writeRole(
  { operation, name }: RoleAsked,
  { user_account: account, user_role: role }: z.infer<ReturnType<typeof roleInput>>,
  { audit, made, query }: HandlerContext,
): Promise<z.infer<typeof roleOutput>> {
  const { role_grant, changed } = await asked<{ role_grant: string | null; changed: boolean }>(
    query,
    `SELECT role_grant, changed FROM platform.${name}($1, $2)`,
    [account, role],
  );
  // No user or no role of the firm, or nothing to take away: one answer and one event.
  if (role_grant === null) throw new RefusedWith('not_found');
  const event = await audit({
    record: { type: 'account', id: account },
    detail: { role, changed },
  });
  if (changed) await tellOfUser(operation, { query }, { account, event });
  made({ role_grant });
  return { role_grant, changed };
}

/**
 * Who may see which practice, and who holds which role, is of the firm, whichever practice it is.
 * The event of a refusal names the user who was asked for.
 */
const target = ({ user_account: id }: { user_account: string }): Target => ({
  firm: true,
  records: [{ type: 'account', id }],
});

/** What is the same for all of them. Lists of their own: a registry freezes what it is given. */
const shared = () =>
  ({
    context: 'access',
    kind: 'change',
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

/**
 * What an administrator does with who may see which practice (FR-P2-004), and with who holds which
 * role (FR-P2-027).
 */
export const accessOperations = (): readonly unknown[] => [
  defineOperation({
    ...shared(),
    name: 'practice.assign',
    permission: 'practice.assign',
    input: input(),
    target,
    output,
    audit: { action: 'practice.assigned' },
    handler: (wanted, context: HandlerContext) =>
      write(
        { operation: 'practice.assign', one: 'practice_assign', every: 'practices_assign_all' },
        wanted,
        context,
      ),
  }),
  defineOperation({
    ...shared(),
    name: 'practice.unassign',
    permission: 'practice.assign',
    input: input(),
    target,
    output,
    audit: { action: 'practice.unassigned' },
    handler: (wanted, context: HandlerContext) =>
      write(
        {
          operation: 'practice.unassign',
          one: 'practice_unassign',
          every: 'practices_unassign_all',
        },
        wanted,
        context,
      ),
  }),
  defineOperation({
    ...shared(),
    name: 'user.role.give',
    permission: 'user.role.assign',
    input: roleInput(),
    target,
    output: roleOutput,
    audit: { action: 'user.role.given' },
    handler: (wanted, context: HandlerContext) =>
      writeRole({ operation: 'user.role.give', name: 'role_give' }, wanted, context),
  }),
  defineOperation({
    ...shared(),
    name: 'user.role.end',
    permission: 'user.role.assign',
    input: roleInput(),
    target,
    output: roleOutput,
    audit: { action: 'user.role.ended' },
    handler: (wanted, context: HandlerContext) =>
      writeRole({ operation: 'user.role.end', name: 'role_end' }, wanted, context),
  }),
];
