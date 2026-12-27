-- owner: rcm_owner_tables
-- migrate:up
-- The tables that the operator ships and versions. A release of the product brings a row.
CREATE TABLE platform.operator_table (
  code text PRIMARY KEY CONSTRAINT operator_table_code CHECK (code ~ '^[a-z][a-z0-9_]{0,62}$'),
  milestone integer NOT NULL CONSTRAINT operator_table_milestone CHECK (milestone BETWEEN 1 AND 9),
  source text NOT NULL CONSTRAINT operator_table_source CHECK (pg_catalog.length(source) BETWEEN 1 AND 200),
  -- How often somebody compares the content with its source.
  review_months integer NOT NULL CONSTRAINT operator_table_review CHECK (review_months BETWEEN 1 AND 60),
  used_by text NOT NULL CONSTRAINT operator_table_used_by CHECK (pg_catalog.length(used_by) BETWEEN 1 AND 200)
);
GRANT SELECT ON platform.operator_table TO rcm_owner_scope;
INSERT INTO platform.operator_table (code, milestone, source, review_months, used_by)
VALUES ('holiday_list', 1, 'the list of the federal government', 12,
        'the calendar of a firm and the dates of the playbook');

-- One version of such a table. It is written as a draft with its rows in one transaction,
-- and released by a second person. A wrong draft stays and a higher version is loaded; a
-- released one never changes, because facts name the version that they rest on.
-- The three people are identifiers of the operator's accounts, which are not in this
-- database yet: the writer states them, so what is proved is that two of them differ.
CREATE TABLE platform.operator_table_version (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  operator_table text NOT NULL REFERENCES platform.operator_table (code),
  version integer NOT NULL CONSTRAINT operator_table_version_number CHECK (version BETWEEN 1 AND 1000000),
  owner uuid NOT NULL,
  source text NOT NULL CONSTRAINT operator_table_version_source CHECK (pg_catalog.length(source) BETWEEN 1 AND 1000),
  applies_from date NOT NULL CONSTRAINT operator_table_version_applies CHECK (pg_catalog.isfinite(applies_from)),
  -- The days it covers, both or neither: without them it covers every day.
  covers_from date,
  covers_to date,
  last_reviewed_on date,
  prepared_by uuid NOT NULL,
  released_by uuid,
  change_request uuid,
  released_at timestamp with time zone,
  state text NOT NULL CONSTRAINT operator_table_version_state CHECK (state IN ('draft', 'released')),
  CONSTRAINT operator_table_version_covers CHECK (
    (covers_from IS NULL) = (covers_to IS NULL) AND covers_from <= covers_to
    AND pg_catalog.isfinite(covers_from) AND pg_catalog.isfinite(covers_to)),
  CONSTRAINT operator_table_version_released CHECK (
    (state = 'released') = (released_by IS NOT NULL) AND (state = 'released') = (released_at IS NOT NULL)),
  CONSTRAINT operator_table_version_two_people CHECK (released_by <> prepared_by),
  UNIQUE (operator_table, version),
  -- So that a reference can carry the table and name no version of another one.
  UNIQUE (id, operator_table)
);
-- In the order in which one of them answers for a day.
CREATE INDEX operator_table_version_answers ON platform.operator_table_version
  (operator_table, covers_from DESC NULLS LAST, version DESC) WHERE state = 'released';
GRANT SELECT ON platform.operator_table_version TO rcm_owner_scope;

-- The holidays of a year in one version, each on the day it is observed.
CREATE TABLE platform.holiday_list (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  operator_table_version uuid NOT NULL REFERENCES platform.operator_table_version (id),
  item_key text NOT NULL CONSTRAINT holiday_list_item_key CHECK (item_key ~ '^[a-z0-9][a-z0-9_.-]{0,119}$'),
  year integer NOT NULL CONSTRAINT holiday_list_year CHECK (year BETWEEN 2000 AND 2100),
  UNIQUE (operator_table_version, year),
  UNIQUE (operator_table_version, item_key)
);
GRANT SELECT ON platform.holiday_list TO rcm_owner_scope;

CREATE TABLE platform.holiday_list_day (
  holiday_list uuid NOT NULL REFERENCES platform.holiday_list (id),
  observed_on date NOT NULL CONSTRAINT holiday_list_day_observed CHECK (pg_catalog.isfinite(observed_on)),
  PRIMARY KEY (holiday_list, observed_on)
);
GRANT SELECT ON platform.holiday_list_day TO rcm_owner_scope;

-- What a version may become: a draft is released, and nothing else, for every role but a
-- superuser. The limits: the owner of the table can switch the triggers off, as for
-- audit.action, and the check of the catalogue then says so; and a plain UPDATE of the owner
-- can release a draft without the hash that the function below asks for.
CREATE FUNCTION platform.operator_table_version_kept() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- What a release writes. Every other column stays, those of a later release of the
  -- product among them.
  written constant text[] := '{state,released_by,released_at}';
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.state <> 'draft' THEN
        RAISE EXCEPTION 'a version begins as a draft' USING ERRCODE = 'restrict_violation';
      END IF;
      RETURN NEW;
    ELSIF TG_OP <> 'UPDATE' THEN
      RAISE EXCEPTION 'a version is never removed: load a higher one'
        USING ERRCODE = 'restrict_violation';
    ELSIF OLD.state <> 'draft' OR NEW.state <> 'released'
          OR to_jsonb(NEW) - written <> to_jsonb(OLD) - written THEN
      RAISE EXCEPTION 'a version is released and otherwise never changed: load a higher one'
        USING ERRCODE = 'restrict_violation';
    END IF;
    NEW.released_at := clock_timestamp();
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER version_only_released BEFORE INSERT OR UPDATE OR DELETE ON platform.operator_table_version
  FOR EACH ROW EXECUTE FUNCTION platform.operator_table_version_kept();
CREATE TRIGGER version_never_emptied BEFORE TRUNCATE ON platform.operator_table_version
  FOR EACH STATEMENT EXECUTE FUNCTION platform.operator_table_version_kept();

-- The rows of the holidays: added under a draft of that table, and never changed or
-- removed. Which version a row is of is asked for each one, so a new list of a released
-- version is refused as a new day of an old list is.
CREATE FUNCTION platform.holiday_row_kept() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  version_of uuid;
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF TG_OP <> 'INSERT' THEN
      RAISE EXCEPTION 'a row of a version is never changed or removed: load a higher version'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF TG_TABLE_NAME = 'holiday_list' THEN
      version_of := NEW.operator_table_version;
    ELSE
      SELECT l.operator_table_version INTO version_of
        FROM platform.holiday_list AS l WHERE l.id = NEW.holiday_list;
    END IF;
    -- Shared, so that a release waits for this row or this row for the release.
    PERFORM FROM platform.operator_table_version AS v
      WHERE v.id = version_of AND v.operator_table = 'holiday_list' AND v.state = 'draft'
        FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a row is added under a draft of the holidays only'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER list_kept BEFORE INSERT OR UPDATE OR DELETE ON platform.holiday_list
  FOR EACH ROW EXECUTE FUNCTION platform.holiday_row_kept();
CREATE TRIGGER list_never_emptied BEFORE TRUNCATE ON platform.holiday_list
  FOR EACH STATEMENT EXECUTE FUNCTION platform.holiday_row_kept();
CREATE TRIGGER day_kept BEFORE INSERT OR UPDATE OR DELETE ON platform.holiday_list_day
  FOR EACH ROW EXECUTE FUNCTION platform.holiday_row_kept();
CREATE TRIGGER day_never_emptied BEFORE TRUNCATE ON platform.holiday_list_day
  FOR EACH STATEMENT EXECUTE FUNCTION platform.holiday_row_kept();

-- The SHA-256 of a version as it is stored, in small hex letters: what the second person
-- sees and hands to the release. It is of these lines in UTF-8, each ended by a line feed:
--   operator table version 1            the name and number of this form
--   table <code> / version <number> / owner <uuid>
--   source <its length in bytes>:<source>
--   applies_from <day> / covers_from <day, or -> / covers_to <day, or ->
-- and then for each list by its year: list <year> <item_key>, and under it for each day in
-- order: day <day>. A day is YYYY-MM-DD. The source alone can hold a line feed, and its
-- length says where it ends. Null for a version that is not there.
CREATE FUNCTION platform.operator_table_version_hash(version uuid) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  RETURN (
    SELECT encode(sha256(convert_to(
             'operator table version 1' || chr(10)
             || 'table ' || v.operator_table || chr(10)
             || 'version ' || v.version || chr(10)
             || 'owner ' || v.owner || chr(10)
             || 'source ' || octet_length(convert_to(v.source, 'UTF8')) || ':' || v.source || chr(10)
             || 'applies_from ' || to_char(v.applies_from::timestamp, 'YYYY-MM-DD') || chr(10)
             || 'covers_from ' || coalesce(to_char(v.covers_from::timestamp, 'YYYY-MM-DD'), '-') || chr(10)
             || 'covers_to ' || coalesce(to_char(v.covers_to::timestamp, 'YYYY-MM-DD'), '-') || chr(10)
             || coalesce((SELECT string_agg(
                                   'list ' || l.year || ' ' || l.item_key || chr(10)
                                   || coalesce((SELECT string_agg(
                                                         'day ' || to_char(d.observed_on::timestamp, 'YYYY-MM-DD') || chr(10),
                                                         '' ORDER BY d.observed_on)
                                                  FROM platform.holiday_list_day AS d
                                                 WHERE d.holiday_list = l.id), ''),
                                   '' ORDER BY l.year)
                            FROM platform.holiday_list AS l
                           WHERE l.operator_table_version = v.id), ''), 'UTF8')), 'hex')
      FROM platform.operator_table_version AS v
     WHERE v.id = operator_table_version_hash.version);

-- Releases a draft for the second person, who names what was seen. It answers a word:
-- released, not_found, not_draft, same_person, empty or other_content, and only the first
-- one has written. Empty is a version without a list or with a list of no day: it would
-- answer "unknown" for ever or, worse, "no". It runs with the rights of its caller, and no
-- role that logs in may run it.
-- It locks the version first, and a row that is added locks it shared: whoever comes second
-- waits, and then sees what the first one did.
CREATE FUNCTION platform.operator_table_release(
  table_code text, version_number integer, second_person uuid, seen_sha256 text
) RETURNS text
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  found_version record;
BEGIN
  SELECT v.id, v.state, v.prepared_by INTO found_version
    FROM platform.operator_table_version AS v
   WHERE v.operator_table = table_code AND v.version = version_number
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  ELSIF found_version.state <> 'draft' THEN
    RETURN 'not_draft';
  ELSIF second_person IS NULL OR second_person = found_version.prepared_by THEN
    RETURN 'same_person';
  ELSIF NOT EXISTS (SELECT FROM platform.holiday_list AS l
                     WHERE l.operator_table_version = found_version.id)
        OR EXISTS (SELECT FROM platform.holiday_list AS l
                    WHERE l.operator_table_version = found_version.id
                      AND NOT EXISTS (SELECT FROM platform.holiday_list_day AS d
                                       WHERE d.holiday_list = l.id)) THEN
    RETURN 'empty';
  ELSIF seen_sha256 IS DISTINCT FROM platform.operator_table_version_hash(found_version.id) THEN
    RETURN 'other_content';
  END IF;
  UPDATE platform.operator_table_version AS v
     SET state = 'released', released_by = second_person, released_at = clock_timestamp()
   WHERE v.id = found_version.id;
  RETURN 'released';
END
$$;
-- migrate:down
