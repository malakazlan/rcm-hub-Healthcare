import { createHash } from 'node:crypto';
import type { Table } from '@rcm/schema';
import type { Place, Seeded } from './rows.ts';

/** Someone who opens a scope: a name for the findings, and a session token. */
export interface Caller {
  name: string;
  token: string;
}

/** A token as sign-in will make one: 43 characters. Invented at run time, from a name. */
export const tokenOf = (who: string): string =>
  createHash('sha256').update(`an invented session of ${who}`).digest('base64url');

/**
 * The people with defined access, written by hand, because in the identity tables a row
 * is access: an administrator of each firm who holds every practice and every permission
 * a table names, and a member of staff of firm A with one practice and no permission.
 * Each bystander account of a place gets a session and nothing else. The firms and the
 * practices are those of the places.
 */
export function cast(
  seeded: Seeded,
  tables: Table[],
  [inA1, , inB1]: [Place, Place, Place],
  bystanders: Place[],
): { sql: string; callers: Caller[] } {
  const firmA = seeded.firm(inA1.firm);
  const firmB = seeded.firm(inB1.firm);
  const people = [
    { name: 'adminA', firm: firmA, practice: null, isAdministrator: true },
    {
      name: 'staffA1',
      firm: firmA,
      practice: seeded.practice(inA1.practice),
      isAdministrator: false,
    },
    { name: 'adminB', firm: firmB, practice: null, isAdministrator: true },
  ].map((person) => ({ ...person, account: seeded.account(person.name) }));
  const permissions = [
    ...new Set(tables.flatMap(({ shape }) => (shape.by === 'firm' ? [shape.permission] : []))),
  ].sort();
  const sessions = [
    ...people,
    ...bystanders.map((place) => ({
      name: place.account,
      firm: seeded.firm(place.firm),
      account: seeded.account(place.account),
    })),
  ];
  const administrators = people.filter(({ isAdministrator }) => isAdministrator);
  const list = (rows: string[]): string => rows.join(',\n  ');
  const sql = `
INSERT INTO identity.account (id, firm_id, kind, state) VALUES
  ${list(people.map(({ account, firm }) => `('${account}', '${firm}', 'firm_user', 'active')`))};
INSERT INTO identity.permission_key (name, permission_group) VALUES
  ${list(permissions.map((name) => `('${name}', 'administration')`))};
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state) VALUES
  ${list(permissions.map((name) => `('${name}', 'invented', 'administration', 'C3', 'yes', 'firm', false, 'cast', 'in_force')`))};
INSERT INTO identity.role_key (code, side) VALUES ('cast_administrator', 'firm');
INSERT INTO identity.role (code, name, version, release, state)
VALUES ('cast_administrator', 'cast administrator', 1, 'cast', 'in_force');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, 'firm', false
  FROM identity.role r, identity.permission p
 WHERE r.code = 'cast_administrator' AND p.release = 'cast';
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state) VALUES
  ${list(administrators.map(({ account, firm }) => `('${firm}', '${account}', 'firm_user', 'cast_administrator', 'firm', 'in_force')`))};
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
  ${list(
    people.map(
      ({ account, firm, practice }) =>
        `('${firm}', '${account}', ${practice === null ? 'true, NULL' : `false, '${practice}'`}, 'in_force')`,
    ),
  )};
INSERT INTO identity.session
  (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state) VALUES
  ${list(
    sessions.map(
      ({ name, account, firm }) =>
        `('${firm}', '${account}', decode('${createHash('sha256').update(tokenOf(name)).digest('hex')}', 'hex'),
    clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`,
    ),
  )};
`;
  return { sql, callers: sessions.map(({ name }) => ({ name, token: tokenOf(name) })) };
}
