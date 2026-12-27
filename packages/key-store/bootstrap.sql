-- Generated from packages/key-store/src/roles.ts. Do not edit:
-- change that file and run `node packages/key-store/src/write-bootstrap.ts`.

-- Roles belong to the whole server. None has a password: login is by certificate.
DO $$
DECLARE
  wanted text;
BEGIN
  FOREACH wanted IN ARRAY ARRAY['rcm_owner_keys', 'rcm_keys_migration', 'rcm_key_service'] LOOP
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = wanted) THEN
      EXECUTE pg_catalog.format('CREATE ROLE %I', wanted);
    END IF;
  END LOOP;
END
$$;

ALTER ROLE rcm_owner_keys NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL;

ALTER ROLE rcm_keys_migration LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL CONNECTION LIMIT 2;
ALTER ROLE rcm_keys_migration RESET ALL;
ALTER ROLE rcm_keys_migration SET statement_timeout = 60000;
ALTER ROLE rcm_keys_migration SET idle_in_transaction_session_timeout = 5000;
ALTER ROLE rcm_keys_migration SET transaction_timeout = 0;
ALTER ROLE rcm_keys_migration SET lock_timeout = 2000;
ALTER ROLE rcm_keys_migration SET deadlock_timeout = 500;
ALTER ROLE rcm_keys_migration SET client_connection_check_interval = 1000;
ALTER ROLE rcm_keys_migration SET search_path = pg_catalog, pg_temp;

ALTER ROLE rcm_key_service LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL CONNECTION LIMIT 20;
ALTER ROLE rcm_key_service RESET ALL;
ALTER ROLE rcm_key_service SET statement_timeout = 5000;
ALTER ROLE rcm_key_service SET idle_in_transaction_session_timeout = 5000;
ALTER ROLE rcm_key_service SET transaction_timeout = 10000;
ALTER ROLE rcm_key_service SET lock_timeout = 2000;
ALTER ROLE rcm_key_service SET deadlock_timeout = 500;
ALTER ROLE rcm_key_service SET client_connection_check_interval = 1000;
ALTER ROLE rcm_key_service SET search_path = pg_catalog, pg_temp;

-- The migration login acts as an owner only when it asks to, never by default.
GRANT rcm_owner_keys TO rcm_keys_migration WITH INHERIT FALSE, SET TRUE;
REVOKE ADMIN OPTION FOR rcm_owner_keys FROM rcm_keys_migration;

-- What every role would otherwise have without being given it.
DO $$
DECLARE
  found pg_catalog.regprocedure;
  other name;
  ours text;
BEGIN
  -- A limit can also be set for one role in one database, where it wins over the role's own.
  FOREACH ours IN ARRAY ARRAY['rcm_owner_keys', 'rcm_keys_migration', 'rcm_key_service'] LOOP
    EXECUTE pg_catalog.format('ALTER ROLE %I IN DATABASE %I RESET ALL', ours, pg_catalog.current_database());
  END LOOP;
  -- The other databases of the server are no way round: there the lists below are whole.
  FOR other IN
    SELECT d.datname FROM pg_catalog.pg_database d
     WHERE d.datallowconn AND d.datname <> pg_catalog.current_database()
  LOOP
    EXECUTE pg_catalog.format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', other);
  END LOOP;
  EXECUTE pg_catalog.format('REVOKE ALL ON DATABASE %I FROM PUBLIC, rcm_owner_keys, rcm_keys_migration, rcm_key_service', pg_catalog.current_database());
  EXECUTE pg_catalog.format('GRANT CONNECT ON DATABASE %I TO rcm_keys_migration, rcm_key_service', pg_catalog.current_database());
  EXECUTE pg_catalog.format('GRANT CREATE ON DATABASE %I TO rcm_owner_keys', pg_catalog.current_database());
  FOR found IN
    SELECT p.oid FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace
       AND p.proname ~ '^(pg_(try_)?advisory_|lo_|loread$|lowrite$|pg_notify$|pg_cancel_backend$|pg_terminate_backend$)'
  LOOP
    EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', found);
  END LOOP;
END
$$;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE USAGE ON LANGUAGE plpgsql FROM PUBLIC;
-- An owner writes functions in it; a role that logs in could run any block of it.
GRANT USAGE ON LANGUAGE plpgsql TO rcm_owner_keys;
ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_keys REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Where the migration run records what it applied. One run at a time holds the lock.
CREATE SCHEMA IF NOT EXISTS platform AUTHORIZATION rcm_owner_keys;
CREATE TABLE IF NOT EXISTS platform.schema_migration (
  name text PRIMARY KEY,
  sha256 text NOT NULL,
  applied_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now()
);
ALTER TABLE platform.schema_migration OWNER TO rcm_owner_keys;

GRANT USAGE ON SCHEMA platform TO rcm_keys_migration;
GRANT SELECT, INSERT ON platform.schema_migration TO rcm_keys_migration;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint), pg_catalog.pg_advisory_unlock(bigint) TO rcm_keys_migration;
