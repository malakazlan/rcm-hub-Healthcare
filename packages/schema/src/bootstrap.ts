import type { Limits, Login, Owner } from './roles.ts';

const neverThese = 'NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT';

/** Functions of PostgreSQL that work across firms or outside every policy (record 003). */
export const revokedFunctions =
  '^(pg_(try_)?advisory_|lo_|loread$|lowrite$|pg_notify$|pg_cancel_backend$|pg_terminate_backend$)';

/**
 * What is given of these all the same, by role. The take of the queue holds one lock for each
 * class to the end of its transaction, and no lock of a session (record 014 point 3). The
 * begin of an upload holds one for its firm in the same way (ST-P4-006).
 */
const ownersExecute = new Map([
  ['rcm_owner_queue', ['pg_advisory_xact_lock(integer,integer)']],
  ['rcm_owner_files', ['pg_advisory_xact_lock(integer,integer)']],
]);
/** A login that acts as the owners lets one migration run at a time. */
const actorsExecute = ['pg_advisory_lock(bigint)', 'pg_advisory_unlock(bigint)'];

/** Who may execute which of them: the bootstrap gives it, and the check asks for it. */
export const systemRights = (
  owners: Owner[],
  logins: Pick<Login, 'name' | 'actsAsOwners'>[],
): { role: string; functions: string[] }[] =>
  [
    ...owners.map(({ name }) => ({ role: name, functions: ownersExecute.get(name) ?? [] })),
    ...logins.map(({ name, actsAsOwners }) => ({
      role: name,
      functions: actsAsOwners ? actorsExecute : [],
    })),
  ].filter(({ functions }) => functions.length > 0);

/**
 * How often, in milliseconds, PostgreSQL looks whether the caller of a running statement
 * is still there. Without it a statement runs to its end after the pooler hung up on its
 * caller, and holds one of the role's connections all that time. Like every limit of a
 * role, a caller can lift it for itself, which is why the data package refuses `SET`.
 */
export const connectionCheck = 1000;

/** The role settings a login carries, as PostgreSQL stores them. */
export function settingsOf({ limits, readOnly }: Login): Record<string, string> {
  const milliseconds = (limit: number | null): string => String(limit ?? 0);
  const names: Record<keyof Limits, string> = {
    statement: 'statement_timeout',
    idleInTransaction: 'idle_in_transaction_session_timeout',
    transaction: 'transaction_timeout',
    lockWait: 'lock_timeout',
    deadlock: 'deadlock_timeout',
  };
  return {
    ...Object.fromEntries(
      Object.entries(names).map(([limit, name]) => [
        name,
        milliseconds(limits[limit as keyof Limits]),
      ]),
    ),
    client_connection_check_interval: String(connectionCheck),
    // A temporary object must never be found before a real one.
    search_path: 'pg_catalog, pg_temp',
    ...(readOnly ? { default_transaction_read_only: 'on' } : {}),
  };
}

/** Refuses a login whose lock wait would end before the database looked for a deadlock. */
function refuseLateDeadlock({ name, limits: { deadlock, lockWait } }: Login): void {
  if (Number.isInteger(deadlock) && deadlock > 0 && deadlock < (lockWait ?? Infinity)) return;
  throw new Error(
    `${name}: the time to look for a deadlock is ${String(deadlock)} ms, not a whole number above 0 and below its lock wait of ${String(lockWait ?? 'any')} ms`,
  );
}

/**
 * The SQL that creates the roles with their limits and takes from PUBLIC what no role of
 * ours may have by default. The superuser runs it on a database of the product; it can run
 * any number of times and puts a changed limit back. PostgreSQL takes `deadlock_timeout`
 * from a superuser only, or from a role that was given the right to set it. `sources` is the
 * folder of the `roles.ts` that the two lists are from.
 */
export function renderBootstrap(
  owners: Owner[],
  logins: Login[],
  sources = 'packages/schema/src',
): string {
  logins.forEach(refuseLateDeadlock);
  const ownerNames = owners.map(({ name }) => name);
  const loginNames = logins.map(({ name }) => name);
  const actors = logins.filter(({ actsAsOwners }) => actsAsOwners).map(({ name }) => name);

  return `-- Generated from ${sources}/roles.ts. Do not edit:
-- change that file and run \`node ${sources}/write-bootstrap.ts\`.

-- Roles belong to the whole server. None has a password: login is by certificate.
DO $$
DECLARE
  wanted text;
BEGIN
  FOREACH wanted IN ARRAY ARRAY[${[...ownerNames, ...loginNames].map(quote).join(', ')}] LOOP
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = wanted) THEN
      EXECUTE pg_catalog.format('CREATE ROLE %I', wanted);
    END IF;
  END LOOP;
END
$$;

${ownerNames.map((name) => `ALTER ROLE ${name} NOLOGIN ${neverThese} PASSWORD NULL;`).join('\n')}

${logins.map(renderLogin).join('\n\n')}

-- The migration login acts as an owner only when it asks to, never by default.
${actors.flatMap((actor) => ownerNames.map((owner) => `GRANT ${owner} TO ${actor} WITH INHERIT FALSE, SET TRUE;\nREVOKE ADMIN OPTION FOR ${owner} FROM ${actor};`)).join('\n')}

-- What every role would otherwise have without being given it.
DO $$
DECLARE
  found pg_catalog.regprocedure;
  other name;
  ours text;
BEGIN
  -- A limit can also be set for one role in one database, where it wins over the role's own.
  FOREACH ours IN ARRAY ARRAY[${[...ownerNames, ...loginNames].map(quote).join(', ')}] LOOP
    EXECUTE pg_catalog.format('ALTER ROLE %I IN DATABASE %I RESET ALL', ours, pg_catalog.current_database());
  END LOOP;
  -- The other databases of the server are no way round: there the lists below are whole.
  FOR other IN
    SELECT d.datname FROM pg_catalog.pg_database d
     WHERE d.datallowconn AND d.datname <> pg_catalog.current_database()
  LOOP
    EXECUTE pg_catalog.format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', other);
  END LOOP;
  EXECUTE pg_catalog.format('REVOKE ALL ON DATABASE %I FROM PUBLIC, ${[...ownerNames, ...loginNames].join(', ')}', pg_catalog.current_database());
  EXECUTE pg_catalog.format('GRANT CONNECT ON DATABASE %I TO ${loginNames.join(', ')}', pg_catalog.current_database());
  EXECUTE pg_catalog.format('GRANT CREATE ON DATABASE %I TO ${ownerNames.join(', ')}', pg_catalog.current_database());
  FOR found IN
    SELECT p.oid FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace
       AND p.proname ~ ${quote(revokedFunctions)}
  LOOP
    EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', found);
  END LOOP;
END
$$;
${systemRights(owners, [])
  .map((one) => `${renderSystemRight(one)}\n`)
  .join('')}REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE USAGE ON LANGUAGE plpgsql FROM PUBLIC;
-- An owner writes functions in it; a role that logs in could run any block of it.
GRANT USAGE ON LANGUAGE plpgsql TO ${ownerNames.join(', ')};
${ownerNames.map((name) => `ALTER DEFAULT PRIVILEGES FOR ROLE ${name} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;`).join('\n')}

-- Where the migration run records what it applied. One run at a time holds the lock.
CREATE SCHEMA IF NOT EXISTS platform AUTHORIZATION ${ownerNames[0] ?? ''};
CREATE TABLE IF NOT EXISTS platform.schema_migration (
  name text PRIMARY KEY,
  sha256 text NOT NULL,
  applied_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now()
);
ALTER TABLE platform.schema_migration OWNER TO ${ownerNames[0] ?? ''};
${ownerNames
  .slice(1)
  .map(
    (name) =>
      `-- Each other owner makes its own things in that schema, and owns nothing else there.\nGRANT USAGE, CREATE ON SCHEMA platform TO ${name};`,
  )
  .join('\n')}
${actors
  .map(
    (actor) => `GRANT USAGE ON SCHEMA platform TO ${actor};
GRANT SELECT, INSERT ON platform.schema_migration TO ${actor};`,
  )
  .join('\n')}
${systemRights([], logins).map(renderSystemRight).join('\n')}
`;
}

const renderSystemRight = ({ role, functions }: { role: string; functions: string[] }): string =>
  `GRANT EXECUTE ON FUNCTION ${functions.map((one) => `pg_catalog.${one}`).join(', ')} TO ${role};`;

function renderLogin(login: Login): string {
  const { name, connections } = login;
  return [
    `ALTER ROLE ${name} LOGIN ${neverThese} PASSWORD NULL CONNECTION LIMIT ${String(connections)};`,
    `ALTER ROLE ${name} RESET ALL;`,
    ...Object.entries(settingsOf(login)).map(
      ([setting, value]) => `ALTER ROLE ${name} SET ${setting} = ${value};`,
    ),
  ].join('\n');
}

const quote = (text: string): string => `'${text.replaceAll("'", "''")}'`;
