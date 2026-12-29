import { createHash } from 'node:crypto';

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;

export const [firmA, firmB, firmC] = [uuid('0a'), uuid('0b'), uuid('0c')] as const;
/** Two practices of the first firm, one of the second, and one of a firm that is suspended. */
export const [a1, a2, b1, c1] = [uuid('a1'), uuid('a2'), uuid('b1'), uuid('c1')] as const;
/** The id of nothing. */
export const nowhere = uuid('ff');

interface One {
  account: string;
  firm: string;
  /** The one practice that is assigned, or null for every practice of the firm. */
  practice: string | null;
  /** Both roles hold `file.upload`. Null holds nothing. */
  role: 'biller' | 'team_lead' | null;
}
export const people = {
  biller: { account: uuid('d1'), firm: firmA, practice: a1, role: 'biller' },
  /** The same, another person. */
  colleague: { account: uuid('d2'), firm: firmA, practice: a1, role: 'biller' },
  /** Works for the other practice of the firm alone. */
  neighbour: { account: uuid('d3'), firm: firmA, practice: a2, role: 'biller' },
  lead: { account: uuid('d4'), firm: firmA, practice: null, role: 'team_lead' },
  visitor: { account: uuid('d5'), firm: firmA, practice: a1, role: null },
  /** As the biller, until a test takes the practice away. */
  leaver: { account: uuid('d6'), firm: firmA, practice: a1, role: 'biller' },
  /** As the biller, until a test takes the role away. */
  mover: { account: uuid('d7'), firm: firmA, practice: a1, role: 'biller' },
  elsewhere: { account: uuid('d8'), firm: firmB, practice: null, role: 'biller' },
  suspended: { account: uuid('d9'), firm: firmC, practice: null, role: 'biller' },
} as const satisfies Record<string, One>;
export type Person = keyof typeof people;

/** A session token, invented here from a name. */
export const tokenOf = (who: Person): string =>
  createHash('sha256').update(`an invented session of ${who}`).digest('base64url');
const hashOf = (who: Person): string => createHash('sha256').update(tokenOf(who)).digest('hex');

const everyone = Object.entries(people) as [Person, One][];
const list = (row: (who: Person, one: One) => string): string =>
  everyone.map(([who, one]) => row(who, one)).join(', ');

/** Three firms with their people, who may upload files or may not, for an empty database. */
export const uploadsSql = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
  ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York'),
  ('${firmC}', 'suspended_contract', false, 'America/New_York');
INSERT INTO identity.practice (id, firm_id, state) VALUES
  ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'),
  ('${b1}', '${firmB}', 'active'), ('${c1}', '${firmC}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state) VALUES
  ${list((_, { account, firm }) => `('${account}', '${firm}', 'firm_user', 'active')`)};
INSERT INTO identity.permission_key (name, permission_group) VALUES ('file.upload', 'work');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
VALUES ('file.upload', 'invented', 'work', 'C4', 'yes', 'firm', false, 'r1', 'in_force');
INSERT INTO identity.role_key (code, side) VALUES ('biller', 'firm'), ('team_lead', 'firm');
INSERT INTO identity.role (code, name, version, release, state)
VALUES ('biller', 'biller', 1, 'r1', 'in_force'), ('team_lead', 'team lead', 1, 'r1', 'in_force');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, 'assigned', false FROM identity.role r, identity.permission p;
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state) VALUES
  ${everyone
    .filter(([, { role }]) => role !== null)
    .map(
      ([, { account, firm, role }]) =>
        `('${firm}', '${account}', 'firm_user', '${String(role)}', 'firm', 'in_force')`,
    )
    .join(', ')};
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
  ${list(
    (_, { account, firm, practice }) =>
      `('${firm}', '${account}', ${practice === null ? 'true, NULL' : `false, '${practice}'`}, 'in_force')`,
  )};
INSERT INTO identity.session
  (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
VALUES ${list(
  (who, { account, firm }) =>
    `('${firm}', '${account}', decode('${hashOf(who)}', 'hex'),
      clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`,
)};`;
