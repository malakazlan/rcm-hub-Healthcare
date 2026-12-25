-- owner: rcm_owner_scope
-- migrate:up
CREATE TABLE platform.scope_key (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  inner_pad bytea NOT NULL,
  outer_pad bytea NOT NULL,
  made_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT scope_key_pads CHECK (
    pg_catalog.octet_length(inner_pad) = 64 AND pg_catalog.octet_length(outer_pad) = 64
  )
);
COMMENT ON TABLE platform.scope_key IS 'The key that signs a scope, as the two pads of HMAC-SHA-256. Only the functions of its owner read it';

-- A new key, and of the old ones only the newest stays: a scope signed a moment ago is
-- still read. Every migration run ends with it.
CREATE FUNCTION platform.scope_key_renew() RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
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

-- How a list stands in the head: how many it holds, and its hash.
CREATE FUNCTION platform.scope_list(listed text) RETURNS bytea
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  RETURN int4send(coalesce(cardinality(string_to_array(nullif(listed, ''), ',')), 0))
         || sha256(convert_to(listed, 'UTF8'));

-- The one verification. It answers the head when the carrier of this transaction is a
-- scope that was signed for it, and null for everything else; null denies.
CREATE FUNCTION platform.scope_checked() RETURNS bytea
  LANGUAGE plpgsql STABLE PARALLEL RESTRICTED SET search_path = pg_catalog, pg_temp
AS $$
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
$$;

-- The readers. Each one asks the verification itself (record 002, point 3).
CREATE FUNCTION platform.scope_firm() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN encode(substring(platform.scope_checked() FROM 7 FOR 16), 'hex')::uuid;

CREATE FUNCTION platform.scope_account() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN nullif(encode(substring(platform.scope_checked() FROM 23 FOR 16), 'hex')::uuid,
                '00000000-0000-0000-0000-000000000000'::uuid);

CREATE FUNCTION platform.scope_kind() RETURNS text
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN (ARRAY['staff', 'portal', 'operator', 'job', 'platform', 'link'])[get_byte(platform.scope_checked(), 38)];

CREATE FUNCTION platform.scope_origin() RETURNS text
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN (ARRAY['person', 'agent', 'import', 'rule_run', 'platform'])[get_byte(platform.scope_checked(), 39)];

CREATE FUNCTION platform.scope_all() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN get_byte(platform.scope_checked(), 40) = 1;

CREATE FUNCTION platform.scope_practices() RETURNS uuid[]
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN CASE WHEN platform.scope_checked() IS NOT NULL
              THEN coalesce(string_to_array(nullif(current_setting('rcm.scope_practices', true), ''), ',')::uuid[],
                            '{}'::uuid[]) END;

CREATE FUNCTION platform.scope_has(code text) RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN CASE WHEN platform.scope_checked() IS NOT NULL
              THEN code = ANY (string_to_array(current_setting('rcm.scope_permissions', true), ',')) END;

CREATE FUNCTION platform.scope_purpose() RETURNS text
  LANGUAGE sql STABLE PARALLEL RESTRICTED SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  RETURN convert_from(substring(platform.scope_checked() FROM 135), 'UTF8');

-- The one writer. An opener calls it as its last step, with what it derived from a token.
-- It refuses a transaction that has its identifier already, and then gives it one: that is
-- "once", and nothing a caller does takes an identifier away (record 002, point 4).
CREATE FUNCTION platform.scope_write(
  firm uuid, account uuid, kind text, origin text, every_practice boolean,
  practices uuid[], permissions text[], purpose text
) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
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
$$;

GRANT EXECUTE ON FUNCTION
  platform.scope_firm(), platform.scope_account(), platform.scope_kind(), platform.scope_origin(),
  platform.scope_all(), platform.scope_practices(), platform.scope_has(text), platform.scope_purpose()
  TO rcm_application, rcm_emergency;
GRANT EXECUTE ON FUNCTION platform.scope_key_renew() TO rcm_migration;
-- migrate:down
