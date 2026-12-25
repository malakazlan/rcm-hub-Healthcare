import type { Client } from 'pg';
import { settingsOf } from './bootstrap.ts';
import { logins, owners } from './roles.ts';

interface LiveRole {
  name: string;
  can_login: boolean;
  connections: number;
  settings: string[] | null;
  forbidden: string[];
  member_of: string[];
  owns: string[];
}

/**
 * Compares the roles of the server with `roles.ts` and names every difference: a role that
 * is not declared, a limit that differs, an attribute no role of ours may hold, a membership
 * and an owned object. An empty list is the only good answer.
 */
export async function roleDifferences(client: Client): Promise<string[]> {
  const { rows } = await client.query<LiveRole>(`
    SELECT r.rolname AS name, r.rolcanlogin AS can_login, r.rolconnlimit AS connections,
           (SELECT s.setconfig FROM pg_catalog.pg_db_role_setting s
             WHERE s.setrole = r.oid AND s.setdatabase = 0) AS settings,
           ARRAY(SELECT attribute FROM (VALUES
                   ('SUPERUSER', r.rolsuper), ('CREATEDB', r.rolcreatedb),
                   ('CREATEROLE', r.rolcreaterole), ('REPLICATION', r.rolreplication),
                   ('BYPASSRLS', r.rolbypassrls), ('INHERIT', r.rolinherit),
                   ('a password', r.rolpassword IS NOT NULL)) AS held (attribute, is_set)
                  WHERE is_set ORDER BY attribute) AS forbidden,
           ARRAY(SELECT g.rolname::text FROM pg_catalog.pg_auth_members m
                   JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
                  WHERE m.member = r.oid ORDER BY 1) AS member_of,
           ARRAY(SELECT c.oid::regclass::text FROM pg_catalog.pg_class c WHERE c.relowner = r.oid
                 UNION ALL
                 SELECT p.oid::regprocedure::text FROM pg_catalog.pg_proc p WHERE p.proowner = r.oid
                 UNION ALL
                 SELECT 'schema ' || n.nspname FROM pg_catalog.pg_namespace n WHERE n.nspowner = r.oid
                 UNION ALL
                 SELECT 'database ' || d.datname FROM pg_catalog.pg_database d WHERE d.datdba = r.oid
                 ORDER BY 1) AS owns
      FROM pg_catalog.pg_authid r
     WHERE r.rolname !~ '^pg_' AND r.oid <> 10
     ORDER BY r.rolname`);

  const ownerNames = new Set(owners.map(({ name }) => name));
  const declared = new Map(logins.map((login) => [login.name, login]));
  const live = new Set(rows.map(({ name }) => name));
  const missing = [...ownerNames, ...declared.keys()]
    .filter((name) => !live.has(name))
    .map((name) => `${name}: declared in roles.ts and missing`);

  const found = rows.flatMap((role) => {
    const said = (text: string): string => `${role.name}: ${text}`;
    const attributes = role.forbidden.map((attribute) => said(`${attribute} is set`));
    if (ownerNames.has(role.name)) {
      return [
        ...attributes,
        ...(role.can_login ? [said('an owner can log in')] : []),
        ...role.member_of.map((group) => said(`is a member of ${group}`)),
      ];
    }
    const login = declared.get(role.name);
    if (login === undefined) return [said('not declared in roles.ts')];

    const wanted = settingsOf(login);
    const set = new Map((role.settings ?? []).map((pair) => split(pair)));
    const allowed = login.actsAsOwners ? ownerNames : new Set<string>();
    return [
      ...attributes,
      ...(role.connections === login.connections
        ? []
        : [
            said(
              `connection limit is ${String(role.connections)}, declared ${String(login.connections)}`,
            ),
          ]),
      ...[...new Set([...Object.keys(wanted), ...set.keys()])]
        .sort()
        .filter((name) => set.get(name) !== wanted[name])
        .map((name) =>
          said(`${name} is ${set.get(name) ?? 'not set'}, declared ${wanted[name] ?? 'not set'}`),
        ),
      ...role.owns.map((object) => said(`owns ${object}`)),
      ...role.member_of
        .filter((group) => !allowed.has(group))
        .map((group) => said(`is a member of ${group}`)),
      ...[...allowed]
        .filter((group) => !role.member_of.includes(group))
        .map((group) => said(`is not a member of ${group}`)),
    ];
  });
  return [...missing, ...found];
}

function split(pair: string): [string, string] {
  const at = pair.indexOf('=');
  return [pair.slice(0, at), pair.slice(at + 1)];
}
