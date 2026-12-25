--
-- PostgreSQL database dump
--



SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: platform; Type: SCHEMA; Schema: -; Owner: rcm_owner_tables
--

CREATE SCHEMA platform;


ALTER SCHEMA platform OWNER TO rcm_owner_tables;

--
-- Name: SCHEMA platform; Type: COMMENT; Schema: -; Owner: rcm_owner_tables
--

COMMENT ON SCHEMA platform IS 'Tables of the platform itself, such as the record of applied migrations';


--
-- Name: scope_checked(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_checked() RETURNS bytea
    LANGUAGE plpgsql STABLE PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  carried constant text := current_setting('rcm.scope_head', true);
  practices constant text := current_setting('rcm.scope_practices', true);
  permissions constant text := current_setting('rcm.scope_permissions', true);
  raw bytea;
  head bytea;
  size integer;
BEGIN
  -- A head of 134 to 197 bytes and a signature of 32, in lower-case hex. (A pattern that
  -- counts the digits itself costs half a millisecond a call.) These tests keep what
  -- follows from raising an error; what decides is the signature.
  IF carried IS NULL OR practices IS NULL OR permissions IS NULL
     OR length(carried) NOT BETWEEN 332 AND 458 OR length(carried) % 2 = 1
     OR carried !~ '^[0-9a-f]+$' THEN
    RETURN NULL;
  END IF;
  raw := decode(carried, 'hex');
  size := octet_length(raw) - 32;
  head := substring(raw FROM 1 FOR size);
  -- The label and the version of the format first: a value signed for another use is no
  -- scope. The last field says how long it is, and the head ends where it says.
  IF substring(head FROM 1 FOR 6) <> decode('73636f706501', 'hex') OR get_byte(head, 133) <> size - 134 THEN
    RETURN NULL;
  END IF;
  -- The signature: under the present key, or under the one before it while the present
  -- one is younger than an hour. The two sides are compared through a hash, so that the
  -- time of the comparison says nothing about how many bytes of a guess were right.
  IF NOT EXISTS (
    SELECT
      FROM (SELECT k.inner_pad, k.outer_pad,
                   row_number() OVER newest_first AS place,
                   first_value(k.made_at) OVER newest_first AS present_since
              FROM platform.scope_key AS k
            WINDOW newest_first AS (ORDER BY k.made_at DESC, k.id DESC)) AS signing
     WHERE (signing.place = 1
            OR (signing.place = 2 AND signing.present_since > now() - interval '1 hour'))
       AND sha256(sha256(signing.outer_pad || sha256(signing.inner_pad || head)))
           = sha256(substring(raw FROM size + 1))
  ) THEN
    RETURN NULL;
  END IF;
  -- This backend, the start of this transaction and its identifier. A transaction that
  -- has no identifier reads nothing: the writer gives it one.
  IF substring(head FROM 42 FOR 20) IS DISTINCT FROM
     int4send(pg_backend_pid()) || timestamptz_send(now()) || xid8send(pg_current_xact_id_if_assigned())
  THEN
    RETURN NULL;
  END IF;
  -- The two lists beside the head are the signed ones.
  IF substring(head FROM 62 FOR 72) <> platform.scope_list(practices) || platform.scope_list(permissions) THEN
    RETURN NULL;
  END IF;
  RETURN head;
END
$_$;


ALTER FUNCTION platform.scope_checked() OWNER TO rcm_owner_scope;

--
-- Name: scope_account(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_account() RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN NULLIF((encode(SUBSTRING(platform.scope_checked() FROM 23 FOR 16), 'hex'::text))::uuid, '00000000-0000-0000-0000-000000000000'::uuid);


ALTER FUNCTION platform.scope_account() OWNER TO rcm_owner_scope;

--
-- Name: scope_all(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_all() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (get_byte(platform.scope_checked(), 40) = 1);


ALTER FUNCTION platform.scope_all() OWNER TO rcm_owner_scope;

--
-- Name: scope_firm(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_firm() RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (encode(SUBSTRING(platform.scope_checked() FROM 7 FOR 16), 'hex'::text))::uuid;


ALTER FUNCTION platform.scope_firm() OWNER TO rcm_owner_scope;

--
-- Name: scope_has(text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_has(code text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN CASE WHEN (platform.scope_checked() IS NOT NULL) THEN (code = ANY (string_to_array(current_setting('rcm.scope_permissions'::text, true), ','::text))) ELSE NULL::boolean END;


ALTER FUNCTION platform.scope_has(code text) OWNER TO rcm_owner_scope;

--
-- Name: scope_key_renew(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_key_renew() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  secret bytea;
BEGIN
  SELECT string_agg(uuid_send(gen_random_uuid()), ''::bytea) INTO STRICT secret
    FROM generate_series(1, 4);
  -- Newer than every key there is, also when the clock has stepped back: otherwise the
  -- new key would be the one this call removes.
  INSERT INTO platform.scope_key (inner_pad, outer_pad, made_at)
  SELECT string_agg(set_byte(decode('00', 'hex'), 0, get_byte(secret, at) # 54), ''::bytea ORDER BY at),
         string_agg(set_byte(decode('00', 'hex'), 0, get_byte(secret, at) # 92), ''::bytea ORDER BY at),
         greatest(clock_timestamp(),
                  (SELECT max(k.made_at) + interval '1 microsecond' FROM platform.scope_key AS k))
    FROM generate_series(0, 63) AS at;
  DELETE FROM platform.scope_key AS old
   WHERE old.id NOT IN (SELECT kept.id FROM platform.scope_key AS kept
                         ORDER BY kept.made_at DESC, kept.id DESC LIMIT 2);
END
$$;


ALTER FUNCTION platform.scope_key_renew() OWNER TO rcm_owner_scope;

--
-- Name: scope_kind(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_kind() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (ARRAY['staff'::text, 'portal'::text, 'operator'::text, 'job'::text, 'platform'::text, 'link'::text])[get_byte(platform.scope_checked(), 38)];


ALTER FUNCTION platform.scope_kind() OWNER TO rcm_owner_scope;

--
-- Name: scope_list(text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_list(listed text) RETURNS bytea
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    RETURN (int4send(COALESCE(cardinality(string_to_array(NULLIF(listed, ''::text), ','::text)), 0)) || sha256(convert_to(listed, 'UTF8'::name)));


ALTER FUNCTION platform.scope_list(listed text) OWNER TO rcm_owner_scope;

--
-- Name: scope_origin(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_origin() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (ARRAY['person'::text, 'agent'::text, 'import'::text, 'rule_run'::text, 'platform'::text])[get_byte(platform.scope_checked(), 39)];


ALTER FUNCTION platform.scope_origin() OWNER TO rcm_owner_scope;

--
-- Name: scope_practices(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_practices() RETURNS uuid[]
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN CASE WHEN (platform.scope_checked() IS NOT NULL) THEN COALESCE((string_to_array(NULLIF(current_setting('rcm.scope_practices'::text, true), ''::text), ','::text))::uuid[], '{}'::uuid[]) ELSE NULL::uuid[] END;


ALTER FUNCTION platform.scope_practices() OWNER TO rcm_owner_scope;

--
-- Name: scope_purpose(); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_purpose() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN convert_from(SUBSTRING(platform.scope_checked() FROM 135), 'UTF8'::name);


ALTER FUNCTION platform.scope_purpose() OWNER TO rcm_owner_scope;

--
-- Name: scope_write(uuid, uuid, text, text, boolean, uuid[], text[], text); Type: FUNCTION; Schema: platform; Owner: rcm_owner_scope
--

CREATE FUNCTION platform.scope_write(firm uuid, account uuid, kind text, origin text, every_practice boolean, practices uuid[], permissions text[], purpose text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  nobody constant uuid := '00000000-0000-0000-0000-000000000000';
  kind_code constant integer :=
    array_position(ARRAY['staff', 'portal', 'operator', 'job', 'platform', 'link'], kind);
  origin_code constant integer :=
    array_position(ARRAY['person', 'agent', 'import', 'rule_run', 'platform'], origin);
  practice_list text;
  permission_list text;
  present record;
  head bytea;
BEGIN
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a scope is written once in a transaction, before anything else is written'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF firm IS NULL OR firm = nobody OR account = nobody OR kind_code IS NULL OR origin_code IS NULL
     OR every_practice IS NULL OR practices IS NULL OR permissions IS NULL OR purpose IS NULL
     OR array_position(practices, NULL) IS NOT NULL
     OR EXISTS (SELECT FROM unnest(permissions) AS code
                 WHERE code IS NULL OR code !~ '^[a-z][a-z0-9_.]*$')
     OR purpose !~ '^[a-z0-9_.]{0,63}$' THEN
    RAISE EXCEPTION 'a scope cannot be written from these values'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT k.inner_pad, k.outer_pad INTO present
    FROM platform.scope_key AS k ORDER BY k.made_at DESC, k.id DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no key signs a scope: the migration run makes one'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  practice_list := coalesce(
    (SELECT string_agg(listed.practice::text, ',' ORDER BY listed.practice)
       FROM (SELECT DISTINCT unnest(practices) AS practice) AS listed), '');
  permission_list := coalesce(
    (SELECT string_agg(listed.code, ',' ORDER BY listed.code COLLATE "C")
       FROM (SELECT DISTINCT unnest(permissions) AS code) AS listed), '');
  -- Typed values in a fixed order, each of a stated length, so that no two scopes give the
  -- same bytes. With pg_current_xact_id() the transaction has its identifier.
  head := decode('73636f706501', 'hex')
    || uuid_send(firm) || uuid_send(coalesce(account, nobody))
    || set_byte(decode('00', 'hex'), 0, kind_code) || set_byte(decode('00', 'hex'), 0, origin_code)
    || set_byte(decode('00', 'hex'), 0, every_practice::integer)
    || int4send(pg_backend_pid()) || timestamptz_send(now()) || xid8send(pg_current_xact_id())
    || platform.scope_list(practice_list) || platform.scope_list(permission_list)
    || set_byte(decode('00', 'hex'), 0, octet_length(purpose)) || convert_to(purpose, 'UTF8');
  PERFORM set_config('rcm.scope_practices', practice_list, true),
          set_config('rcm.scope_permissions', permission_list, true),
          set_config('rcm.scope_head',
                     encode(head || sha256(present.outer_pad || sha256(present.inner_pad || head)), 'hex'),
                     true);
END
$_$;


ALTER FUNCTION platform.scope_write(firm uuid, account uuid, kind text, origin text, every_practice boolean, practices uuid[], permissions text[], purpose text) OWNER TO rcm_owner_scope;

--
-- Name: uuid7_floor(timestamp with time zone); Type: FUNCTION; Schema: platform; Owner: rcm_owner_tables
--

CREATE FUNCTION platform.uuid7_floor(instant timestamp with time zone) RETURNS uuid
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    RETURN ((lpad(to_hex((floor((EXTRACT(epoch FROM instant) * (1000)::numeric)))::bigint), 12, '0'::text) || repeat('0'::text, 20)))::uuid;


ALTER FUNCTION platform.uuid7_floor(instant timestamp with time zone) OWNER TO rcm_owner_tables;

--
-- Name: FUNCTION uuid7_floor(instant timestamp with time zone); Type: COMMENT; Schema: platform; Owner: rcm_owner_tables
--

COMMENT ON FUNCTION platform.uuid7_floor(instant timestamp with time zone) IS 'The smallest version 7 id of a millisecond: where a month of a monthly table begins';


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: schema_migration; Type: TABLE; Schema: platform; Owner: rcm_owner_tables
--

CREATE TABLE platform.schema_migration (
    name text NOT NULL,
    sha256 text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);


ALTER TABLE platform.schema_migration OWNER TO rcm_owner_tables;

--
-- Name: scope_key; Type: TABLE; Schema: platform; Owner: rcm_owner_scope
--

CREATE TABLE platform.scope_key (
    id uuid DEFAULT uuidv7() NOT NULL,
    inner_pad bytea NOT NULL,
    outer_pad bytea NOT NULL,
    made_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT scope_key_pads CHECK (((octet_length(inner_pad) = 64) AND (octet_length(outer_pad) = 64)))
);


ALTER TABLE platform.scope_key OWNER TO rcm_owner_scope;

--
-- Name: TABLE scope_key; Type: COMMENT; Schema: platform; Owner: rcm_owner_scope
--

COMMENT ON TABLE platform.scope_key IS 'The key that signs a scope, as the two pads of HMAC-SHA-256. Only the functions of its owner read it';


--
-- Name: schema_migration schema_migration_pkey; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_tables
--

ALTER TABLE ONLY platform.schema_migration
    ADD CONSTRAINT schema_migration_pkey PRIMARY KEY (name);


--
-- Name: scope_key scope_key_pkey; Type: CONSTRAINT; Schema: platform; Owner: rcm_owner_scope
--

ALTER TABLE ONLY platform.scope_key
    ADD CONSTRAINT scope_key_pkey PRIMARY KEY (id);


--
-- Name: SCHEMA platform; Type: ACL; Schema: -; Owner: rcm_owner_tables
--

GRANT ALL ON SCHEMA platform TO rcm_owner_scope;
GRANT USAGE ON SCHEMA platform TO rcm_migration;
GRANT USAGE ON SCHEMA platform TO rcm_application;
GRANT USAGE ON SCHEMA platform TO rcm_emergency;


--
-- Name: SCHEMA public; Type: ACL; Schema: -; Owner: pg_database_owner
--

REVOKE USAGE ON SCHEMA public FROM PUBLIC;


--
-- Name: LANGUAGE plpgsql; Type: ACL; Schema: -; Owner: postgres
--

REVOKE ALL ON LANGUAGE plpgsql FROM PUBLIC;
GRANT ALL ON LANGUAGE plpgsql TO rcm_owner_tables;
GRANT ALL ON LANGUAGE plpgsql TO rcm_owner_scope;


--
-- Name: FUNCTION lo_close(integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_close(integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_creat(integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_creat(integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_create(oid); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_create(oid) FROM PUBLIC;


--
-- Name: FUNCTION lo_from_bytea(oid, bytea); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_from_bytea(oid, bytea) FROM PUBLIC;


--
-- Name: FUNCTION lo_get(oid); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_get(oid) FROM PUBLIC;


--
-- Name: FUNCTION lo_get(oid, bigint, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_get(oid, bigint, integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_lseek(integer, integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_lseek(integer, integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_lseek64(integer, bigint, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_lseek64(integer, bigint, integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_open(oid, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_open(oid, integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_put(oid, bigint, bytea); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_put(oid, bigint, bytea) FROM PUBLIC;


--
-- Name: FUNCTION lo_tell(integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_tell(integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_tell64(integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_tell64(integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_truncate(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_truncate(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION lo_truncate64(integer, bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_truncate64(integer, bigint) FROM PUBLIC;


--
-- Name: FUNCTION lo_unlink(oid); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lo_unlink(oid) FROM PUBLIC;


--
-- Name: FUNCTION loread(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.loread(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION lowrite(integer, bytea); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.lowrite(integer, bytea) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_lock(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_lock(bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO rcm_migration;


--
-- Name: FUNCTION pg_advisory_lock(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_lock(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_lock_shared(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_lock_shared(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_lock_shared(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_lock_shared(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_unlock(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_unlock(bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION pg_catalog.pg_advisory_unlock(bigint) TO rcm_migration;


--
-- Name: FUNCTION pg_advisory_unlock(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_unlock(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_unlock_all(); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_unlock_all() FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_unlock_shared(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_unlock_shared(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_unlock_shared(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_unlock_shared(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_xact_lock(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_xact_lock(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_xact_lock(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_xact_lock(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_xact_lock_shared(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_xact_lock_shared(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_advisory_xact_lock_shared(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_advisory_xact_lock_shared(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_cancel_backend(integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_cancel_backend(integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_notify(text, text); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_notify(text, text) FROM PUBLIC;


--
-- Name: FUNCTION pg_terminate_backend(pid integer, timeout bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_terminate_backend(pid integer, timeout bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_lock(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_lock(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_lock(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_lock(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_lock_shared(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_lock_shared(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_lock_shared(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_lock_shared(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_xact_lock(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_xact_lock(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_xact_lock(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_xact_lock(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_xact_lock_shared(bigint); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_xact_lock_shared(bigint) FROM PUBLIC;


--
-- Name: FUNCTION pg_try_advisory_xact_lock_shared(integer, integer); Type: ACL; Schema: pg_catalog; Owner: postgres
--

REVOKE ALL ON FUNCTION pg_catalog.pg_try_advisory_xact_lock_shared(integer, integer) FROM PUBLIC;


--
-- Name: FUNCTION scope_checked(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_checked() FROM PUBLIC;


--
-- Name: FUNCTION scope_account(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_account() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_account() TO rcm_emergency;


--
-- Name: FUNCTION scope_all(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_all() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_all() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_all() TO rcm_emergency;


--
-- Name: FUNCTION scope_firm(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_firm() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_firm() TO rcm_emergency;


--
-- Name: FUNCTION scope_has(code text); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_has(code text) FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_has(code text) TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_has(code text) TO rcm_emergency;


--
-- Name: FUNCTION scope_key_renew(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_key_renew() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_key_renew() TO rcm_migration;


--
-- Name: FUNCTION scope_kind(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_kind() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_kind() TO rcm_emergency;


--
-- Name: FUNCTION scope_list(listed text); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_list(listed text) FROM PUBLIC;


--
-- Name: FUNCTION scope_origin(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_origin() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_origin() TO rcm_emergency;


--
-- Name: FUNCTION scope_practices(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_practices() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_practices() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_practices() TO rcm_emergency;


--
-- Name: FUNCTION scope_purpose(); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_purpose() FROM PUBLIC;
GRANT ALL ON FUNCTION platform.scope_purpose() TO rcm_application;
GRANT ALL ON FUNCTION platform.scope_purpose() TO rcm_emergency;


--
-- Name: FUNCTION scope_write(firm uuid, account uuid, kind text, origin text, every_practice boolean, practices uuid[], permissions text[], purpose text); Type: ACL; Schema: platform; Owner: rcm_owner_scope
--

REVOKE ALL ON FUNCTION platform.scope_write(firm uuid, account uuid, kind text, origin text, every_practice boolean, practices uuid[], permissions text[], purpose text) FROM PUBLIC;


--
-- Name: FUNCTION uuid7_floor(instant timestamp with time zone); Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

REVOKE ALL ON FUNCTION platform.uuid7_floor(instant timestamp with time zone) FROM PUBLIC;


--
-- Name: TABLE schema_migration; Type: ACL; Schema: platform; Owner: rcm_owner_tables
--

GRANT SELECT,INSERT ON TABLE platform.schema_migration TO rcm_migration;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: rcm_owner_scope
--

ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_scope REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: rcm_owner_tables
--

ALTER DEFAULT PRIVILEGES FOR ROLE rcm_owner_tables REVOKE ALL ON FUNCTIONS FROM PUBLIC;


--
-- PostgreSQL database dump complete
--


