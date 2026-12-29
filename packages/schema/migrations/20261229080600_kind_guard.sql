-- owner: rcm_owner_tables
-- migrate:up
-- The way out of a restricted kind needs a request that two people agreed to (FR-P4-133),
-- whoever changes the row. Whoever applies one names it in the setting for its transaction.
-- Between two kinds that one permission opens there is no way out.
CREATE FUNCTION files.kind_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- By the mark that the gate reads, or by the kind where that says more.
  was constant text := coalesce(files.restricted_permission(OLD.restricted_kind),
                                files.restricted_permission(OLD.document_kind));
BEGIN
  IF was IS NOT NULL
     AND (was IS DISTINCT FROM files.restricted_permission(NEW.document_kind)
          OR was IS DISTINCT FROM files.restricted_permission(NEW.restricted_kind))
     AND coalesce(current_setting('rcm.files_change_request', true), '')
           !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'kind_two_people' USING ERRCODE = 'check_violation', CONSTRAINT = 'kind_two_people';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER kind_guard BEFORE UPDATE OF document_kind, restricted_kind ON files.part
  FOR EACH ROW EXECUTE FUNCTION files.kind_guard();
-- migrate:down
