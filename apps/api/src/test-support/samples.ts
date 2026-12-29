import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import {
  catalogue,
  defineAction,
  defineOperation,
  rows,
  type Operation,
  type Rows,
} from '@rcm/catalogue';
import { RefusedWith, type HandlerContext, type RefusalAnswer } from '@rcm/dispatcher';
import type { FastifyRequest } from 'fastify';
import * as z from 'zod';

const uuid = (tail: string): string => `0193b000-0000-7000-8000-0000000000${tail}`;
export const [firmA, firmB] = [uuid('0a'), uuid('0b')];
/** Two practices of the first firm, and one of the second. */
export const [a1, a2, b1] = [uuid('a1'), uuid('a2'), uuid('b1')] as const;
/** A note of each practice, and the id of none. */
export const [noteOfA1, noteOfA2, noteOfB1, noNote] = [
  uuid('f1'),
  uuid('f2'),
  uuid('f3'),
  uuid('ff'),
] as const;

const people = {
  /** Holds both permissions, and is assigned to `a1`. */
  worker: { account: uuid('d1'), firm: firmA, practice: a1, hasRole: true },
  /** Is assigned to `a1` and holds no role. */
  visitor: { account: uuid('d2'), firm: firmA, practice: a1, hasRole: false },
  /** As the worker, in the second firm. */
  outsider: { account: uuid('d3'), firm: firmB, practice: b1, hasRole: true },
} as const;
export type Person = keyof typeof people;
const everyone = Object.entries(people);

/** A token as sign-in will make one. Invented here, from a name. */
export const tokenOf = (who: string): string =>
  createHash('sha256').update(`an invented session of ${who} at the route`).digest('base64url');
const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');

/** Takes the token from a header of the tests, and none that is not of this form. */
export const sampleTokenOf = ({ headers }: FastifyRequest): string | undefined => {
  const token = headers['x-sample-token'];
  return typeof token === 'string' && token.length === 43 ? token : undefined;
};

const listOf = (rowOf: (person: (typeof everyone)[number]) => string): string =>
  everyone.map(rowOf).join(', ');
export const fixture = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
  ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
INSERT INTO identity.practice (id, firm_id, state) VALUES
  ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'), ('${b1}', '${firmB}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state) VALUES
  ${listOf(([, { account, firm }]) => `('${account}', '${firm}', 'firm_user', 'active')`)};
INSERT INTO identity.permission_key (name, permission_group)
VALUES ('sample.note.read', 'read'), ('sample.note.add', 'work');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
VALUES ('sample.note.read', 'invented', 'read', 'C3', 'yes', 'firm', false, 'r1', 'in_force'),
       ('sample.note.add', 'invented', 'work', 'C3', 'yes', 'firm', false, 'r1', 'in_force');
INSERT INTO identity.role_key (code, side) VALUES ('note_keeper', 'firm');
INSERT INTO identity.role (code, name, version, release, state)
VALUES ('note_keeper', 'note keeper', 1, 'r1', 'in_force');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, 'assigned', false FROM identity.role r, identity.permission p;
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
SELECT firm_id, id, kind, 'note_keeper', 'firm', 'in_force' FROM identity.account
WHERE id IN (${everyone
  .filter(([, { hasRole }]) => hasRole)
  .map(([, { account }]) => `'${account}'`)
  .join(', ')});
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
VALUES ${listOf(
  ([, { account, firm, practice }]) =>
    `('${firm}', '${account}', false, '${practice}', 'in_force')`,
)};
INSERT INTO identity.session
  (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
VALUES ${listOf(
  ([who, { account, firm }]) =>
    `('${firm}', '${account}', decode('${hashOf(tokenOf(who))}', 'hex'),
      clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`,
)};
INSERT INTO audit.record_type (code, of_practice) VALUES ('note', true);

CREATE SCHEMA sample;
GRANT USAGE ON SCHEMA sample TO rcm_application;
CREATE TABLE sample.note (
  id uuid PRIMARY KEY,
  firm_id uuid NOT NULL,
  practice_id uuid NOT NULL,
  body text NOT NULL,
  UNIQUE (firm_id, body)
);
INSERT INTO sample.note (id, firm_id, practice_id, body) VALUES
  ('${noteOfA1}', '${firmA}', '${a1}', 'the first note'),
  ('${noteOfA2}', '${firmA}', '${a2}', 'a note of another practice'),
  ('${noteOfB1}', '${firmB}', '${b1}', 'a note of another firm');
ALTER TABLE sample.note ENABLE ROW LEVEL SECURITY;
ALTER TABLE sample.note FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_all ON sample.note TO rcm_application
  USING (firm_id = (SELECT platform.scope_firm())
         AND ((SELECT platform.scope_all())
              OR practice_id = ANY ((SELECT platform.scope_practices())::uuid[])));
GRANT SELECT, INSERT ON sample.note TO rcm_application;
`;

/** What the operations below have in common: a read of one practice that leaves no event. */
const shared = (): Omit<Operation, 'name' | 'target' | 'input' | 'output' | 'handler'> => ({
  context: 'sample',
  kind: 'read',
  permission: 'sample.note.read',
  callers: ['session'],
  runsIn: ['active'],
  idempotency: 'none',
  audit: { none: 'public_status' },
  freshness: 'none',
  activity: true,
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
});
const ofPractice = ({ practice_id }: { practice_id: string }) => ({ practices: [practice_id] });

const noteRead = defineOperation({
  ...shared(),
  name: 'sample.note_read',
  audit: { action: 'note.viewed' },
  target: ({ practice_id, note_id }) => ({
    practices: [practice_id],
    records: [{ type: 'note', id: note_id }],
  }),
  input: z.strictObject({ practice_id: z.uuid(), note_id: z.uuid() }),
  output: z.object({ id: z.uuid(), body: z.string() }),
  handler: async ({ practice_id, note_id }, { audit, query }: HandlerContext) => {
    const [row] = await query<{ id: string; body: string }>(
      'SELECT id, body FROM sample.note WHERE id = $1 AND practice_id = $2',
      [note_id, practice_id],
    );
    if (row === undefined) throw new RefusedWith('not_found');
    await audit({ practice: practice_id, record: { type: 'note', id: note_id } });
    return row;
  },
});

const noteAdd = defineOperation({
  ...shared(),
  name: 'sample.note_add',
  kind: 'change',
  permission: 'sample.note.add',
  idempotency: 'client_key',
  audit: { action: 'note.added' },
  target: ofPractice,
  input: z.strictObject({ practice_id: z.uuid(), body: z.string() }),
  output: z.object({ id: z.uuid() }),
  handler: async (
    { practice_id, body },
    { audit, made, principal, query }: HandlerContext,
  ): Promise<{ id: string }> => {
    const [row] = await query<{ id: string }>(
      `INSERT INTO sample.note (id, firm_id, practice_id, body)
       VALUES (pg_catalog.uuidv7(), $1, $2, $3) RETURNING id`,
      [principal.firmId, practice_id, body],
    );
    if (row === undefined) throw new Error('the row is not told');
    await audit({ practice: practice_id });
    made({ note: row.id, version: 1 });
    return row;
  },
});

/** Says no with the answer it is asked for. */
const noteRefuse = defineOperation({
  ...shared(),
  name: 'sample.note_refuse',
  target: ofPractice,
  input: z.strictObject({ practice_id: z.uuid(), answer: z.string() }),
  output: z.object({}),
  handler: ({ answer }) => Promise.reject(new RefusedWith(answer as RefusalAnswer)),
});

/** Fails with what it was sent, as a careless handler would. */
const noteFail = defineOperation({
  ...shared(),
  name: 'sample.note_fail',
  target: ofPractice,
  input: z.strictObject({ practice_id: z.uuid(), body: z.string() }),
  output: z.object({}),
  handler: (input) => Promise.reject(new Error(JSON.stringify(input))),
});

/** How often `note_wait` began. */
export const waits = { begun: 0 };
/** Runs for longer than a stop waits for the database, and then still needs it. */
const noteWait = defineOperation({
  ...shared(),
  name: 'sample.note_wait',
  target: ofPractice,
  input: z.strictObject({ practice_id: z.uuid() }),
  output: z.object({ notes: z.number() }),
  handler: async (_input, { query }: HandlerContext) => {
    waits.begun += 1;
    await pause(2500);
    return { notes: (await query('SELECT id FROM sample.note')).length };
  },
});

/** Is there, and is not for the callers of the route. */
const noteOfPortal = defineOperation({
  ...shared(),
  name: 'sample.note_portal',
  callers: ['portal'],
  target: ofPractice,
  input: z.strictObject({ practice_id: z.uuid() }),
  output: z.object({}),
  handler: () => Promise.resolve({}),
});

/** Invented operations on `sample.note`, as a module of the product would declare them. */
export const sampleOperations = [
  noteRead,
  noteAdd,
  noteRefuse,
  noteFail,
  noteWait,
  noteOfPortal,
] as const;

/** Their actions. */
export const sampleActions = [
  defineAction({ code: 'note.viewed', class: 'view', detailKeys: [] }),
  defineAction({ code: 'note.added', class: 'change', detailKeys: ['replay'] }),
];

/** What a release of these brings into the database. */
export function sampleRows(): Rows {
  const registry = catalogue(sampleOperations, sampleActions);
  if (!registry.ok) throw new Error(registry.problems.join('\n'));
  return rows(registry);
}
