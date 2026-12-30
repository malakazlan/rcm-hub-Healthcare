-- Generated from packages/schema/src/roles.ts. Do not edit:
-- change that file and run `node packages/schema/src/write-bootstrap.ts`.

-- Roles belong to the whole server. None has a password: login is by certificate.
DO $$
DECLARE
  wanted text;
BEGIN
  FOREACH wanted IN ARRAY ARRAY['rcm_owner_tables', 'rcm_owner_scope', 'rcm_owner_audit', 'rcm_owner_queue', 'rcm_owner_files', 'rcm_owner_session', 'rcm_owner_access', 'rcm_owner_notice', 'rcm_owner_short', 'rcm_migration', 'rcm_application', 'rcm_resolve', 'rcm_sign_in', 'rcm_emergency', 'rcm_queue', 'rcm_job_interactive', 'rcm_job_normal', 'rcm_job_bulk'] LOOP
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = wanted) THEN
      EXECUTE pg_catalog.format('CREATE ROLE %I', wanted);
    END IF;
  END LOOP;
END
$$;

ALTER ROLE rcm_owner_tables NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL;
ALTER ROLE rcm_owner_scope NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL;
ALTER ROLE rcm_owner_audit NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL;
ALTER ROLE rcm_owner_queue NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL;
ALTER ROLE rcm_owner_files NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL;
ALTER ROLE rcm_owner_session NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL;
ALTER ROLE rcm_owner_access NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL;
ALTER ROLE rcm_owner_notice NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL;
ALTER ROLE rcm_owner_short NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL;

ALTER ROLE rcm_migration LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL CONNECTION LIMIT 2;
ALTER ROLE rcm_migration RESET ALL;
ALTER ROLE rcm_migration SET statement_timeout = 60000;
ALTER ROLE rcm_migration SET idle_in_transaction_session_timeout = 5000;
ALTER ROLE rcm_migration SET transaction_timeout = 0;
ALTER ROLE rcm_migration SET lock_timeout = 2000;
ALTER ROLE rcm_migration SET deadlock_timeout = 500;
ALTER ROLE rcm_migration SET client_connection_check_interval = 1000;
ALTER ROLE rcm_migration SET search_path = pg_catalog, pg_temp;

ALTER ROLE rcm_application LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL CONNECTION LIMIT 60;
ALTER ROLE rcm_application RESET ALL;
ALTER ROLE rcm_application SET statement_timeout = 10000;
ALTER ROLE rcm_application SET idle_in_transaction_session_timeout = 5000;
ALTER ROLE rcm_application SET transaction_timeout = 15000;
ALTER ROLE rcm_application SET lock_timeout = 300;
ALTER ROLE rcm_application SET deadlock_timeout = 100;
ALTER ROLE rcm_application SET client_connection_check_interval = 1000;
ALTER ROLE rcm_application SET search_path = pg_catalog, pg_temp;

ALTER ROLE rcm_resolve LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL CONNECTION LIMIT 5;
ALTER ROLE rcm_resolve RESET ALL;
ALTER ROLE rcm_resolve SET statement_timeout = 10000;
ALTER ROLE rcm_resolve SET idle_in_transaction_session_timeout = 5000;
ALTER ROLE rcm_resolve SET transaction_timeout = 15000;
ALTER ROLE rcm_resolve SET lock_timeout = 300;
ALTER ROLE rcm_resolve SET deadlock_timeout = 100;
ALTER ROLE rcm_resolve SET client_connection_check_interval = 1000;
ALTER ROLE rcm_resolve SET search_path = pg_catalog, pg_temp;

ALTER ROLE rcm_sign_in LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL CONNECTION LIMIT 4;
ALTER ROLE rcm_sign_in RESET ALL;
ALTER ROLE rcm_sign_in SET statement_timeout = 10000;
ALTER ROLE rcm_sign_in SET idle_in_transaction_session_timeout = 5000;
ALTER ROLE rcm_sign_in SET transaction_timeout = 15000;
ALTER ROLE rcm_sign_in SET lock_timeout = 300;
ALTER ROLE rcm_sign_in SET deadlock_timeout = 100;
ALTER ROLE rcm_sign_in SET client_connection_check_interval = 1000;
ALTER ROLE rcm_sign_in SET search_path = pg_catalog, pg_temp;

ALTER ROLE rcm_emergency LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL CONNECTION LIMIT 2;
ALTER ROLE rcm_emergency RESET ALL;
ALTER ROLE rcm_emergency SET statement_timeout = 10000;
ALTER ROLE rcm_emergency SET idle_in_transaction_session_timeout = 5000;
ALTER ROLE rcm_emergency SET transaction_timeout = 15000;
ALTER ROLE rcm_emergency SET lock_timeout = 300;
ALTER ROLE rcm_emergency SET deadlock_timeout = 100;
ALTER ROLE rcm_emergency SET client_connection_check_interval = 1000;
ALTER ROLE rcm_emergency SET search_path = pg_catalog, pg_temp;
ALTER ROLE rcm_emergency SET default_transaction_read_only = on;

ALTER ROLE rcm_queue LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL CONNECTION LIMIT 3;
ALTER ROLE rcm_queue RESET ALL;
ALTER ROLE rcm_queue SET statement_timeout = 30000;
ALTER ROLE rcm_queue SET idle_in_transaction_session_timeout = 5000;
ALTER ROLE rcm_queue SET transaction_timeout = 60000;
ALTER ROLE rcm_queue SET lock_timeout = 2000;
ALTER ROLE rcm_queue SET deadlock_timeout = 1000;
ALTER ROLE rcm_queue SET client_connection_check_interval = 1000;
ALTER ROLE rcm_queue SET search_path = pg_catalog, pg_temp;

ALTER ROLE rcm_job_interactive LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL CONNECTION LIMIT 6;
ALTER ROLE rcm_job_interactive RESET ALL;
ALTER ROLE rcm_job_interactive SET statement_timeout = 30000;
ALTER ROLE rcm_job_interactive SET idle_in_transaction_session_timeout = 5000;
ALTER ROLE rcm_job_interactive SET transaction_timeout = 60000;
ALTER ROLE rcm_job_interactive SET lock_timeout = 10000;
ALTER ROLE rcm_job_interactive SET deadlock_timeout = 1000;
ALTER ROLE rcm_job_interactive SET client_connection_check_interval = 1000;
ALTER ROLE rcm_job_interactive SET search_path = pg_catalog, pg_temp;

ALTER ROLE rcm_job_normal LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL CONNECTION LIMIT 4;
ALTER ROLE rcm_job_normal RESET ALL;
ALTER ROLE rcm_job_normal SET statement_timeout = 30000;
ALTER ROLE rcm_job_normal SET idle_in_transaction_session_timeout = 5000;
ALTER ROLE rcm_job_normal SET transaction_timeout = 60000;
ALTER ROLE rcm_job_normal SET lock_timeout = 10000;
ALTER ROLE rcm_job_normal SET deadlock_timeout = 1000;
ALTER ROLE rcm_job_normal SET client_connection_check_interval = 1000;
ALTER ROLE rcm_job_normal SET search_path = pg_catalog, pg_temp;

ALTER ROLE rcm_job_bulk LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL CONNECTION LIMIT 4;
ALTER ROLE rcm_job_bulk RESET ALL;
ALTER ROLE rcm_job_bulk SET statement_timeout = 30000;
ALTER ROLE rcm_job_bulk SET idle_in_transaction_session_timeout = 5000;
ALTER ROLE rcm_job_bulk SET transaction_timeout = 60000;
ALTER ROLE rcm_job_bulk SET lock_timeout = 10000;
ALTER ROLE rcm_job_bulk SET deadlock_timeout = 1000;
ALTER ROLE rcm_job_bulk SET client_connection_check_interval = 1000;
ALTER ROLE rcm_job_bulk SET search_path = pg_catalog, pg_temp;

-- The migration login acts as an owner only when it asks to, never by default.
GRANT rcm_owner_tables TO rcm_migration WITH INHERIT FALSE, SET TRUE;
REVOKE ADMIN OPTION FOR rcm_owner_tables FROM rcm_migration;
GRANT rcm_owner_scope TO rcm_migration WITH INHERIT FALSE, SET TRUE;
REVOKE ADMIN OPTION FOR rcm_owner_scope FROM rcm_migration;
GRANT rcm_owner_audit TO rcm_migration WITH INHERIT FALSE, SET TRUE;
REVOKE ADMIN OPTION FOR rcm_owner_audit FROM rcm_migration;
GRANT rcm_owner_queue TO rcm_migration WITH INHERIT FALSE, SET TRUE;
REVOKE ADMIN OPTION FOR rcm_owner_queue FROM rcm_migration;
GRANT rcm_owner_files TO rcm_migration WITH INHERIT FALSE, SET TRUE;
REVOKE ADMIN OPTION FOR rcm_owner_files FROM rcm_migration;
GRANT rcm_owner_session TO rcm_migration WITH INHERIT FALSE, SET TRUE;
REVOKE ADMIN OPTION FOR rcm_owner_session FROM rcm_migration;
GRANT rcm_owner_access TO rcm_migration WITH INHERIT FALSE, SET TRUE;
REVOKE ADMIN OPTION FOR rcm_owner_access FROM rcm_migration;
GRANT rcm_owner_notice TO rcm_migration WITH INHERIT FALSE, SET TRUE;
REVOKE ADMIN OPTION FOR rcm_owner_notice FROM rcm_migration;
GRANT rcm_owner_short TO rcm_migration WITH INHERIT FALSE, SET TRUE;
REVOKE ADMIN OPTION FOR rcm_owner_short FROM rcm_migration;

-- What every role would otherwise have without being given it.
DO $$
DECLARE
  found pg_catalog.regprocedure;
  other name;
  ours text;
BEGIN
  -- A limit can also be set for one role in one database, where it wins over the role's own.
  FOREACH ours IN ARRAY ARRAY['rcm_owner_tables', 'rcm_owner_scope', 'rcm_owner_audit', 'rcm_owner_queue', 'rcm_owner_files', 'rcm_owner_session', 'rcm_owner_access', 'rcm_owner_notice', 'rcm_owner_short', 'rcm_migration', 'rcm_application', 'rcm_resolve', 'rcm_sign_in', 'rcm_emergency', 'rcm_queue', 'rcm_job_interactive', 'rcm_job_normal', 'rcm_job_bulk'] LOOP
    EXECUTE pg_catalog.format('ALTER ROLE %I IN DATABASE %I RESET ALL', ours, pg_catalog.current_database());
  END LOOP;
  -- The other databases of the server are no way round: there the lists below are whole.
  FOR other IN
    SELECT d.datname FROM pg_catalog.pg_database d
     WHERE d.datallowconn AND d.datname <> pg_catalog.current_database()
  LOOP
    EXECUTE pg_catalog.format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', other);
  END LOOP;
  EXECUTE pg_catalog.format('REVOKE ALL ON DATABASE %I FROM PUBLIC, rcm_owner_tables, rcm_owner_scope, rcm_owner_audit, rcm_owner_queue, rcm_owner_files, rcm_owner_session, rcm_owner_access, rcm_owner_notice, rcm_owner_short, rcm_migration, rcm_application, rcm_resolve, rcm_sign_in, rcm_emergency, rcm_queue, rcm_job_interactive, rcm_job_normal, rcm_job_bulk', pg_catalog.current_database());
  EXECUTE pg_catalog.format('GRANT CONNECT ON DATABASE %I TO rcm_migration, rcm_application, rcm_resolve, rcm_sign_in, rcm_emergency, rcm_queue, rcm_job_interactive, rcm_job_normal, rcm_job_bulk', pg_catalog.current_database());
  EXECUTE pg_catalog.format('GRANT CREATE ON DATABASE %I TO rcm_owner_tables, rcm_owner_scope, rcm_owner_audit, rcm_owner_queue, rcm_owner_files, rcm_owner_session, rcm_owner_access, rcm_owner_notice, rcm_owner_short', pg_catalog.current_database());
  FOR found IN
    SELECT p.oid FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace
       AND p.proname ~ '^(pg_(try_)?advisory_|lo_|loread$|lowrite$|pg_notify$|pg_cancel_backend$|pg_terminate_backend$)'
  LOOP
    EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', found);
  END LOOP;
END
$$;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_xact_lock(integer,integer) TO rcm_owner_queue;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_xact_lock(integer,integer) TO rcm_owner_files;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE USAGE ON LANGUAGE plpgsql FROM PUBLIC;
-- An owner writes functions in it; a role that logs in could run any block of it.
GRANT USAGE ON LANGUAGE plpgsql TO rcm_owner_tables, rcm_owner_scope, rcm_owner_audit, rcm_owner_queue, rcm_owner_files, rcm_owner_session, rcm_owner_access, rcm_owner_notice, rcm_owner_short;
ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_tables REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_scope REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_audit REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_queue REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_files REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_session REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_access REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_notice REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_short REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Where the migration run records what it applied. One run at a time holds the lock.
CREATE SCHEMA IF NOT EXISTS platform AUTHORIZATION rcm_owner_tables;
CREATE TABLE IF NOT EXISTS platform.schema_migration (
  name text PRIMARY KEY,
  sha256 text NOT NULL,
  applied_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now()
);
ALTER TABLE platform.schema_migration OWNER TO rcm_owner_tables;
-- Each other owner makes its own things in that schema, and owns nothing else there.
GRANT USAGE, CREATE ON SCHEMA platform TO rcm_owner_scope;
-- Each other owner makes its own things in that schema, and owns nothing else there.
GRANT USAGE, CREATE ON SCHEMA platform TO rcm_owner_audit;
-- Each other owner makes its own things in that schema, and owns nothing else there.
GRANT USAGE, CREATE ON SCHEMA platform TO rcm_owner_queue;
-- Each other owner makes its own things in that schema, and owns nothing else there.
GRANT USAGE, CREATE ON SCHEMA platform TO rcm_owner_files;
-- Each other owner makes its own things in that schema, and owns nothing else there.
GRANT USAGE, CREATE ON SCHEMA platform TO rcm_owner_session;
-- Each other owner makes its own things in that schema, and owns nothing else there.
GRANT USAGE, CREATE ON SCHEMA platform TO rcm_owner_access;
-- Each other owner makes its own things in that schema, and owns nothing else there.
GRANT USAGE, CREATE ON SCHEMA platform TO rcm_owner_notice;
-- Each other owner makes its own things in that schema, and owns nothing else there.
GRANT USAGE, CREATE ON SCHEMA platform TO rcm_owner_short;
GRANT USAGE ON SCHEMA platform TO rcm_migration;
GRANT SELECT, INSERT ON platform.schema_migration TO rcm_migration;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint), pg_catalog.pg_advisory_unlock(bigint) TO rcm_migration;
