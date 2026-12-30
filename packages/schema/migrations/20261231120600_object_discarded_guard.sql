-- owner: rcm_owner_tables
-- migrate:up
-- An object that was discarded is discarded for good, whoever writes its state: its bytes and its
-- key may be gone (FR-P4-144).
CREATE FUNCTION files.stored_object_state_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.state = 'discarded' AND NEW.state <> 'discarded' THEN
    RAISE EXCEPTION 'stored_object_discarded_final'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stored_object_discarded_final';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER stored_object_state_guard BEFORE UPDATE ON files.stored_object
  FOR EACH ROW EXECUTE FUNCTION files.stored_object_state_guard();
-- migrate:down
