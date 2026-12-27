import type { Client } from 'pg';
import { settingsOf } from './bootstrap.ts';
import { logins, neighbours, owners, type Login, type Owner } from './roles.ts';

interface LiveRole {
  name: string;
  can_login: boolean;
  connections: number;
  settings: string[] | null;
  /** The databases in which the role has settings of its own. */
  set_in: string[];
  forbidden: string[];
  /** Each as the role, a space, and the options that are on. */
  member_of: string[];
  owns: string[];
  /** The rights on this database, as PostgreSQL names them. */
  on_database: string[];
  /** Everything in this database that it owns or holds a right on, and the database itself. */
  reaches: string[];
}

/** How the migration login holds an owner role: it may switch to it, and nothing more. */
const switchOnly = 'SET';

/** The roles that a database declares. */
export interface DeclaredRoles {
  owners: Owner[];
  logins: Login[];
  /** The names of the roles that belong to the other database of the server. */
  neighbours: string[];
}

export const productRoles: DeclaredRoles = { owners, logins, neighbours };

/** What no role of a neighbour may be: with one of these it passes every wall in here. */
const passesWalls = ['SUPERUSER', 'CREATEDB', 'CREATEROLE', 'REPLICATION', 'BYPASSRLS'];

/**
 * Compares the roles of the server with `roles.ts` and names every difference: a role that
 * is not declared, a limit that differs, an attribute no role of ours may hold, a membership
 * and an owned object. A neighbour may be there or not; when it is, it reaches nothing in
 * this database, and its limits are for the check of its own one to compare. A setting of
 * the whole database is reported as well. An empty list is the only good answer. Rights on
 * tablespaces are not read.
 */
export async function roleDifferences(
  client: Client,
  declaredRoles: DeclaredRoles = productRoles,
): Promise<string[]> {
  const { rows } = await client.query<LiveRole>(`
    SELECT r.rolname AS name, r.rolcanlogin AS can_login, r.rolconnlimit AS connections,
           (SELECT s.setconfig FROM pg_catalog.pg_db_role_setting s
             WHERE s.setrole = r.oid AND s.setdatabase = 0) AS settings,
           ARRAY(SELECT d.datname::text FROM pg_catalog.pg_db_role_setting s
                   JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
                  WHERE s.setrole = r.oid ORDER BY 1) AS set_in,
           ARRAY(SELECT attribute FROM (VALUES
                   ('SUPERUSER', r.rolsuper), ('CREATEDB', r.rolcreatedb),
                   ('CREATEROLE', r.rolcreaterole), ('REPLICATION', r.rolreplication),
                   ('BYPASSRLS', r.rolbypassrls), ('INHERIT', r.rolinherit),
                   ('a password', r.rolpassword IS NOT NULL)) AS held (attribute, is_set)
                  WHERE is_set ORDER BY attribute) AS forbidden,
           ARRAY(SELECT pg_catalog.concat_ws(' ', g.rolname,
                          CASE WHEN m.admin_option THEN 'ADMIN' END,
                          CASE WHEN m.inherit_option THEN 'INHERIT' END,
                          CASE WHEN m.set_option THEN 'SET' END)
                   FROM pg_catalog.pg_auth_members m
                   JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
                  WHERE m.member = r.oid ORDER BY 1) AS member_of,
           -- Every kind of object, in every database of the server.
           ARRAY(SELECT CASE WHEN o.dbid = 0 OR d.datname = pg_catalog.current_database()
                             THEN pg_catalog.pg_describe_object(o.classid, o.objid, o.objsubid)
                             ELSE 'an object in database ' || d.datname END
                   FROM pg_catalog.pg_shdepend o
                   LEFT JOIN pg_catalog.pg_database d ON d.oid = o.dbid
                  WHERE o.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
                    AND o.refobjid = r.oid AND o.deptype = 'o'
                  ORDER BY 1) AS owns,
           ARRAY(SELECT a.privilege_type::text
                   FROM pg_catalog.pg_database d,
                        pg_catalog.aclexplode(coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))) a
                  WHERE d.datname = pg_catalog.current_database() AND a.grantee = r.oid
                  ORDER BY 1) AS on_database,
           -- Rights on a column of a table, on a type and on every other kind of object too.
           -- Those on the database itself are read above, each by its name.
           ARRAY(SELECT CASE o.deptype WHEN 'o' THEN 'owns ' ELSE 'holds a right on ' END
                          || pg_catalog.pg_describe_object(o.classid, o.objid, o.objsubid)
                   FROM pg_catalog.pg_shdepend o
                   JOIN pg_catalog.pg_database d ON d.datname = pg_catalog.current_database()
                  WHERE o.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
                    AND o.refobjid = r.oid
                    AND ((o.dbid = d.oid AND o.deptype IN ('o', 'a'))
                         OR (o.classid = 'pg_catalog.pg_database'::pg_catalog.regclass
                             AND o.objid = d.oid AND o.deptype = 'o'))
                  ORDER BY 1) AS reaches
      FROM pg_catalog.pg_authid r
     WHERE r.rolname !~ '^pg_' AND r.oid <> 10
     ORDER BY r.rolname`);

  const ownerNames = new Set(declaredRoles.owners.map(({ name }) => name));
  const ofTheOther = new Set(declaredRoles.neighbours);
  const declared = new Map(declaredRoles.logins.map((login) => [login.name, login]));
  const live = new Set(rows.map(({ name }) => name));
  const missing = [...ownerNames, ...declared.keys()]
    .filter((name) => !live.has(name))
    .map((name) => `${name}: declared in roles.ts and missing`);

  const found = rows.flatMap((role) => {
    const said = (text: string): string => `${role.name}: ${text}`;
    const attributes = role.forbidden.map((attribute) => said(`${attribute} is set`));
    const onDatabase = (allowed: string): string[] =>
      role.on_database
        .filter((right) => right !== allowed)
        .map((right) => said(`holds ${right} on this database`));
    const setElsewhere = role.set_in.map((database) =>
      said(`has settings of its own in database ${database}`),
    );
    if (ownerNames.has(role.name)) {
      return [
        ...attributes,
        ...(role.can_login ? [said('an owner can log in')] : []),
        ...setElsewhere,
        ...onDatabase('CREATE'),
        ...role.member_of.map((group) => said(`is a member of ${nameOf(group)}`)),
      ];
    }
    if (ofTheOther.has(role.name)) {
      return [
        ...role.forbidden
          .filter((attribute) => passesWalls.includes(attribute))
          .map((attribute) => said(`${attribute} is set`)),
        ...role.on_database.map((right) => said(`holds ${right} on this database`)),
        ...role.reaches.map(said),
        ...role.member_of
          .map(nameOf)
          .filter((group) => !ofTheOther.has(group))
          .map((group) => said(`is a member of ${group}`)),
      ];
    }
    const login = declared.get(role.name);
    if (login === undefined) return [said('not declared in roles.ts')];

    const wanted = settingsOf(login);
    const set = new Map((role.settings ?? []).map((pair) => split(pair)));
    const allowed = login.actsAsOwners ? ownerNames : new Set<string>();
    const memberOf = new Map(role.member_of.map((held) => [nameOf(held), optionsOf(held)]));
    return [
      ...attributes,
      ...setElsewhere,
      ...onDatabase('CONNECT'),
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
      ...[...memberOf].flatMap(([group, options]) => {
        if (!allowed.has(group)) return [said(`is a member of ${group}`)];
        return options === switchOnly
          ? []
          : [said(`holds ${group} with "${options}", declared "${switchOnly}"`)];
      }),
      ...[...allowed]
        .filter((group) => !memberOf.has(group))
        .map((group) => said(`is not a member of ${group}`)),
    ];
  });
  return [...missing, ...found, ...(await settingsOfAll(client)), ...(await openDoors(client))];
}

/**
 * What is set for a whole database or for the whole server, and so for every role: with
 * `session_replication_role` no trigger fires. Our limits are of a role, so there is none.
 * The value stays unsaid.
 */
async function settingsOfAll(client: Client): Promise<string[]> {
  const { rows } = await client.query<{ difference: string }>(`
    SELECT 'every role: ' || pg_catalog.split_part(c.setting, '=', 1) || ' is set for '
           || CASE s.setdatabase WHEN 0 THEN 'every database' ELSE 'this database' END AS difference
      FROM pg_catalog.pg_db_role_setting s
     CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) c (setting)
     WHERE s.setrole = 0
       AND s.setdatabase IN (0, (SELECT d.oid FROM pg_catalog.pg_database d
                                  WHERE d.datname = pg_catalog.current_database()))
     ORDER BY 1`);
  return rows.map(({ difference }) => difference);
}

/** What PUBLIC, and so every role, holds on the databases of the server. */
async function openDoors(client: Client): Promise<string[]> {
  const { rows } = await client.query<{ door: string }>(`
    SELECT 'PUBLIC: holds ' || a.privilege_type || ' on database ' || d.datname AS door
      FROM pg_catalog.pg_database d,
           pg_catalog.aclexplode(coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))) a
     WHERE a.grantee = 0 AND d.datallowconn
       AND (d.datname = pg_catalog.current_database() OR a.privilege_type = 'CONNECT')
     ORDER BY 1`);
  return rows.map(({ door }) => door);
}

const nameOf = (membership: string): string => membership.split(' ')[0] ?? '';
const optionsOf = (membership: string): string => membership.split(' ').slice(1).join(' ');

function split(pair: string): [string, string] {
  const at = pair.indexOf('=');
  return [pair.slice(0, at), pair.slice(at + 1)];
}
