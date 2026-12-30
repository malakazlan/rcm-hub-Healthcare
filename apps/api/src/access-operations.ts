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
/** What an event of an invitation says: never whom, whose address is of no account yet. */
const ofInvitations = ['role', 'replay'];

/** The actions of the audit trail that the operations of access write. */
export const accessActions: readonly Action[] = [
  defineAction({ code: 'practice.assigned', class: 'change', detailKeys: [...detailKeys] }),
  defineAction({ code: 'practice.unassigned', class: 'change', detailKeys: [...detailKeys] }),
  defineAction({ code: 'user.role.given', class: 'change', detailKeys: [...ofRoles] }),
  defineAction({ code: 'user.role.ended', class: 'change', detailKeys: [...ofRoles] }),
  defineAction({ code: 'invitation.made', class: 'change', detailKeys: [...ofInvitations] }),
  defineAction({ code: 'invitation.sent_again', class: 'change', detailKeys: [...ofInvitations] }),
  defineAction({ code: 'invitation.revoked', class: 'change', detailKeys: [...ofInvitations] }),
  defineAction({
    code: 'invitation.expired',
    class: 'change',
    detailKeys: ['by'],
    // The function that makes the next one of the address writes it.
    writtenBy: 'function',
  }),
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
  (['own_rights', 'second_person', 'last_administrators', 'limit'] as const).map((one) => [
    one,
    one,
  ]),
);

/** The one row that a function of access answers with. Its no is a refusal with its reason. */
async function asked<Row extends object>(
  query: HandlerContext['query'],
  text: string,
  values: (string | null)[],
): Promise<Row> {
  const [row] = await query<Row>(text, values).catch((error: unknown) => {
    // One of the address is open in the firm: what is stored refuses it, and not who asks.
    if (error instanceof DatabaseError && error.constraint === 'invitation_open') {
      throw new RefusedWith('conflict');
    }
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

/** The code of a role: that of no role is found out by the database. */
const roleCode = () => z.string().regex(/^[a-z_]{1,40}$/);

/** A user, and a role. */
const roleInput = () =>
  z.strictObject({
    user_account: z.uuid().toLowerCase(),
    // Nor `role`: the caller has one too.
    user_role: roleCode(),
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

/**
 * One mailbox, in the one way that the database keeps it once its letters are small: what the
 * head of a mail could read as another address is none. An international domain is written in its
 * ASCII form. Capitals are named, because only those of ASCII have the same small letters there.
 */
const mailbox =
  /^(?=.{1,64}@)[A-Za-z0-9_%+-]+(?:\.[A-Za-z0-9_%+-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?![0-9]+$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** Whom to invite. Nobody asks here whether there is such an address. */
const invitedInput = () =>
  z.strictObject({
    email_address: z.string().max(254).regex(mailbox).toLowerCase(),
    user_role: roleCode().optional(),
  });
const invitationInput = () => z.strictObject({ invitation: z.uuid().toLowerCase() });
const invitationOutput = z.object({ invitation: z.uuid() });

/**
 * As with a role. The event names the invitation and never the address, and the answer is the
 * same whether that is in use elsewhere or not: no function asks (FR-P1-100).
 */
async function writeInvitation(
  call: string,
  values: (string | null)[],
  detail: { role?: string },
  { audit, made, query }: HandlerContext,
): Promise<z.infer<typeof invitationOutput>> {
  const { invitation } = await asked<{ invitation: string | null }>(
    query,
    `SELECT platform.${call} AS invitation`,
    values,
  );
  // No role of a firm, or no invitation of this one that is open: one answer and one event.
  if (invitation === null) throw new RefusedWith('not_found');
  await audit({ record: { type: 'invitation', id: invitation }, detail });
  made({ invitation });
  return { invitation };
}

/** Of the firm, as all of these: the event of a refusal names the invitation, if there was one. */
const ofInvitation = ({ invitation: id }: { invitation: string }): Target => ({
  firm: true,
  records: [{ type: 'invitation', id }],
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
 * What an administrator does with who may see which practice (FR-P2-004), with who holds which
 * role (FR-P2-027), and with whom the firm invites (FR-P1-006).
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
  defineOperation({
    ...shared(),
    name: 'user.invite',
    permission: 'user.invite',
    input: invitedInput(),
    target: () => ({ firm: true }),
    output: invitationOutput,
    audit: { action: 'invitation.made' },
    handler: ({ email_address: address, user_role: role }, context: HandlerContext) =>
      writeInvitation(
        'invitation_make($1, $2)',
        [address, role ?? null],
        { ...(role !== undefined && { role }) },
        context,
      ),
  }),
  defineOperation({
    ...shared(),
    name: 'user.invite.again',
    permission: 'user.invite',
    input: invitationInput(),
    target: ofInvitation,
    output: invitationOutput,
    audit: { action: 'invitation.sent_again' },
    handler: ({ invitation }, context: HandlerContext) =>
      writeInvitation('invitation_again($1)', [invitation], {}, context),
  }),
  defineOperation({
    ...shared(),
    name: 'user.invite.revoke',
    permission: 'user.invite',
    input: invitationInput(),
    target: ofInvitation,
    output: invitationOutput,
    audit: { action: 'invitation.revoked' },
    handler: ({ invitation }, context: HandlerContext) =>
      writeInvitation('invitation_revoke($1)', [invitation], {}, context),
  }),
];
