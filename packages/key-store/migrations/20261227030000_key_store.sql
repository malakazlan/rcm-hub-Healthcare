-- owner: rcm_owner_keys
-- migrate:up
CREATE SCHEMA keys;
GRANT USAGE ON SCHEMA keys TO rcm_key_service;

-- The one database that holds the keys of the product, each only as it is wrapped by
-- another: what wraps the first is never here. A firm, a practice and an object are plain
-- values, because this database knows nothing of any other.
-- A row is added, it is wrapped anew by a later version, and it is destroyed. The triggers
-- below refuse everything else, to the owner of the tables as well.

-- The key of the platform, those of the firms and those of the practices, by version.
CREATE TABLE keys.wrapping_key (
  kind text NOT NULL,
  firm uuid,
  practice uuid,
  version integer NOT NULL,
  -- Empty once it is destroyed.
  wrapped bytea,
  -- The version of the root, or for a practice that of its firm's key.
  wrapped_by_version integer NOT NULL,
  state text NOT NULL DEFAULT 'in_use',
  made_at timestamp with time zone NOT NULL,
  destroyed_at timestamp with time zone,
  CONSTRAINT wrapping_key_kind CHECK (
    CASE kind
      WHEN 'platform' THEN firm IS NULL AND practice IS NULL
      WHEN 'firm' THEN firm IS NOT NULL AND practice IS NULL
      WHEN 'practice' THEN firm IS NOT NULL AND practice IS NOT NULL
      ELSE false
    END),
  CONSTRAINT wrapping_key_versions CHECK (
    version BETWEEN 1 AND 65535 AND wrapped_by_version BETWEEN 1 AND 65535),
  CONSTRAINT wrapping_key_length CHECK (pg_catalog.octet_length(wrapped) = 81),
  CONSTRAINT wrapping_key_state CHECK (
    CASE state
      WHEN 'in_use' THEN wrapped IS NOT NULL AND destroyed_at IS NULL
      WHEN 'destroyed' THEN wrapped IS NULL AND destroyed_at IS NOT NULL
      ELSE false
    END),
  CONSTRAINT wrapping_key_version UNIQUE NULLS NOT DISTINCT (kind, firm, practice, version),
  -- The first version of a practice's key says whose practice it is, and there is one. A
  -- later version is held to the firm of the first by the trigger wrapping_key_of_one_firm.
  CONSTRAINT wrapping_key_practice UNIQUE (practice, version)
);

-- The data key and the hash key of a firm, under the key of the firm, and the hash key of
-- the platform, under that of the platform. Their version is one byte of what they made.
CREATE TABLE keys.leaf_key (
  kind text NOT NULL,
  firm uuid,
  version integer NOT NULL,
  wrapped bytea,
  wrapped_by_version integer NOT NULL,
  state text NOT NULL DEFAULT 'in_use',
  made_at timestamp with time zone NOT NULL,
  destroyed_at timestamp with time zone,
  CONSTRAINT leaf_key_kind CHECK (
    CASE kind
      WHEN 'data' THEN firm IS NOT NULL
      WHEN 'hash' THEN firm IS NOT NULL
      WHEN 'platform_hash' THEN firm IS NULL
      ELSE false
    END),
  CONSTRAINT leaf_key_versions CHECK (
    version BETWEEN 1 AND 255 AND wrapped_by_version BETWEEN 1 AND 65535),
  CONSTRAINT leaf_key_length CHECK (pg_catalog.octet_length(wrapped) = 81),
  CONSTRAINT leaf_key_state CHECK (
    CASE state
      WHEN 'in_use' THEN wrapped IS NOT NULL AND destroyed_at IS NULL
      WHEN 'destroyed' THEN wrapped IS NULL AND destroyed_at IS NOT NULL
      ELSE false
    END),
  CONSTRAINT leaf_key_version UNIQUE NULLS NOT DISTINCT (kind, firm, version)
);

-- One key for one stored object. It is wrapped by the key of its practice, by that of its
-- firm while it has no practice, or by that of the platform for an object of an operator.
CREATE TABLE keys.object_key (
  key_reference uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  object_token uuid NOT NULL CONSTRAINT object_key_object UNIQUE,
  firm uuid,
  practice uuid,
  wrapped_key bytea,
  wrapped_by text NOT NULL,
  wrapping_key_version integer NOT NULL,
  state text NOT NULL DEFAULT 'in_use',
  made_at timestamp with time zone NOT NULL,
  destroyed_at timestamp with time zone,
  CONSTRAINT object_key_wrapped_by CHECK (
    CASE wrapped_by
      WHEN 'practice' THEN firm IS NOT NULL AND practice IS NOT NULL
      WHEN 'firm' THEN firm IS NOT NULL AND practice IS NULL
      WHEN 'platform' THEN firm IS NULL AND practice IS NULL
      ELSE false
    END),
  CONSTRAINT object_key_versions CHECK (wrapping_key_version BETWEEN 1 AND 65535),
  CONSTRAINT object_key_length CHECK (pg_catalog.octet_length(wrapped_key) = 81),
  CONSTRAINT object_key_state CHECK (
    CASE state
      WHEN 'in_use' THEN wrapped_key IS NOT NULL AND destroyed_at IS NULL
      WHEN 'destroyed' THEN wrapped_key IS NULL AND destroyed_at IS NOT NULL
      ELSE false
    END)
);

-- The errors below name a rule and nothing of a row.

-- A row begins in use, at the time of the database, whatever was sent.
CREATE FUNCTION keys.key_begins() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.state IS DISTINCT FROM 'in_use' THEN
    RAISE EXCEPTION 'a key begins in use'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'key_begins';
  END IF;
  NEW.made_at := clock_timestamp();
  NEW.destroyed_at := NULL;
  RETURN NEW;
END
$$;

-- A practice is of one firm: a later version of its key is taken only where the firm has the
-- first one. Of the first there is one for a practice, by a unique key, and no row changes
-- its firm or is removed. So an answer that was true stays true, whatever runs beside it.
-- The first version of another transaction that is not committed is not seen, and then the
-- later one is refused, never let through.
CREATE FUNCTION keys.key_of_one_firm() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM keys.wrapping_key k
     WHERE k.firm = NEW.firm AND k.practice = NEW.practice AND k.version = 1
  ) THEN
    RAISE EXCEPTION 'the first key of the practice is not of this firm'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'key_of_one_firm';
  END IF;
  RETURN NEW;
END
$$;

-- No row is removed: it says that there was a key and when it was destroyed.
CREATE FUNCTION keys.key_stays() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'the row of a key is not removed'
    USING ERRCODE = 'check_violation', CONSTRAINT = 'key_stays';
END
$$;

-- What may become of a key of the first two tables. Every column that is not named here
-- stays as it was, one that a later migration adds as well.
CREATE FUNCTION keys.key_changes() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  may CONSTANT text[] := '{wrapped,wrapped_by_version,state}';
BEGIN
  IF OLD.state = 'destroyed' THEN
    RAISE EXCEPTION 'a destroyed key stays destroyed'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'key_is_destroyed';
  END IF;
  NEW.made_at := OLD.made_at;
  NEW.destroyed_at := NULL;
  IF to_jsonb(NEW) - may = to_jsonb(OLD) - may THEN
    -- It is destroyed.
    IF NEW.state = 'destroyed' AND NEW.wrapped IS NULL
       AND NEW.wrapped_by_version = OLD.wrapped_by_version THEN
      NEW.destroyed_at := clock_timestamp();
      RETURN NEW;
    END IF;
    -- It is wrapped by a later version.
    IF NEW.state = 'in_use' AND NEW.wrapped <> OLD.wrapped
       AND NEW.wrapped_by_version > OLD.wrapped_by_version THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'no such change of a key'
    USING ERRCODE = 'check_violation', CONSTRAINT = 'key_change';
END
$$;

-- What may become of the key of an object: the same, and once the way from the key of its
-- firm to that of a practice.
CREATE FUNCTION keys.object_key_changes() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  may CONSTANT text[] := '{wrapped_key,wrapped_by,practice,wrapping_key_version,state}';
BEGIN
  IF OLD.state = 'destroyed' THEN
    RAISE EXCEPTION 'a destroyed key stays destroyed'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'key_is_destroyed';
  END IF;
  NEW.made_at := OLD.made_at;
  NEW.destroyed_at := NULL;
  IF to_jsonb(NEW) - may = to_jsonb(OLD) - may THEN
    IF NEW.wrapped_by = OLD.wrapped_by AND NEW.practice IS NOT DISTINCT FROM OLD.practice THEN
      -- It is destroyed.
      IF NEW.state = 'destroyed' AND NEW.wrapped_key IS NULL
         AND NEW.wrapping_key_version = OLD.wrapping_key_version THEN
        NEW.destroyed_at := clock_timestamp();
        RETURN NEW;
      END IF;
      -- It is wrapped by a later version.
      IF NEW.state = 'in_use' AND NEW.wrapped_key <> OLD.wrapped_key
         AND NEW.wrapping_key_version > OLD.wrapping_key_version THEN
        RETURN NEW;
      END IF;
    END IF;
    -- It comes to a practice, whose keys have versions of their own.
    IF OLD.wrapped_by = 'firm' AND NEW.wrapped_by = 'practice'
       AND NEW.state = 'in_use' AND NEW.wrapped_key <> OLD.wrapped_key THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'no such change of a key'
    USING ERRCODE = 'check_violation', CONSTRAINT = 'key_change';
END
$$;

CREATE TRIGGER wrapping_key_begins BEFORE INSERT ON keys.wrapping_key
  FOR EACH ROW EXECUTE FUNCTION keys.key_begins();
CREATE TRIGGER wrapping_key_of_one_firm BEFORE INSERT ON keys.wrapping_key
  FOR EACH ROW WHEN (NEW.kind = 'practice' AND NEW.version > 1)
  EXECUTE FUNCTION keys.key_of_one_firm();
CREATE TRIGGER wrapping_key_changes BEFORE UPDATE ON keys.wrapping_key
  FOR EACH ROW EXECUTE FUNCTION keys.key_changes();
CREATE TRIGGER wrapping_key_stays BEFORE DELETE OR TRUNCATE ON keys.wrapping_key
  FOR EACH STATEMENT EXECUTE FUNCTION keys.key_stays();

CREATE TRIGGER leaf_key_begins BEFORE INSERT ON keys.leaf_key
  FOR EACH ROW EXECUTE FUNCTION keys.key_begins();
CREATE TRIGGER leaf_key_changes BEFORE UPDATE ON keys.leaf_key
  FOR EACH ROW EXECUTE FUNCTION keys.key_changes();
CREATE TRIGGER leaf_key_stays BEFORE DELETE OR TRUNCATE ON keys.leaf_key
  FOR EACH STATEMENT EXECUTE FUNCTION keys.key_stays();

CREATE TRIGGER object_key_begins BEFORE INSERT ON keys.object_key
  FOR EACH ROW EXECUTE FUNCTION keys.key_begins();
CREATE TRIGGER object_key_changes BEFORE UPDATE ON keys.object_key
  FOR EACH ROW EXECUTE FUNCTION keys.object_key_changes();
CREATE TRIGGER object_key_stays BEFORE DELETE OR TRUNCATE ON keys.object_key
  FOR EACH STATEMENT EXECUTE FUNCTION keys.key_stays();

GRANT SELECT, INSERT ON keys.wrapping_key, keys.leaf_key, keys.object_key TO rcm_key_service;
GRANT UPDATE (wrapped, wrapped_by_version, state) ON keys.wrapping_key TO rcm_key_service;
GRANT UPDATE (wrapped, wrapped_by_version, state) ON keys.leaf_key TO rcm_key_service;
GRANT UPDATE (wrapped_key, wrapped_by, practice, wrapping_key_version, state)
  ON keys.object_key TO rcm_key_service;
-- migrate:down
