-- owner: rcm_owner_tables
-- migrate:up
-- A step that waits holds its kind: by three columns it refers to the kind, on its side and
-- with its purpose from where the step has it, while it is ready, and to nothing once it has
-- failed. A release that takes the kind away, turns it to the other side or gives its
-- purpose from elsewhere then waits for every open insert and is refused, whoever wrote the
-- step and however. And a step names a purpose where its kind says so, and nowhere else
-- (record 014).
ALTER TABLE queue.step_kind ADD CONSTRAINT step_kind_held UNIQUE (code, of, purpose_from);

ALTER TABLE queue.step
  ADD COLUMN waits_kind text GENERATED ALWAYS AS (CASE WHEN state = 'ready' THEN step_kind END) STORED,
  ADD COLUMN waits_of text GENERATED ALWAYS AS (CASE WHEN state = 'ready' THEN 'firm' END) STORED,
  ADD COLUMN waits_from text GENERATED ALWAYS AS (
    CASE WHEN state = 'ready' THEN CASE WHEN purpose IS NULL THEN 'job' ELSE 'step' END END) STORED,
  ADD CONSTRAINT step_waits_for_kind
    FOREIGN KEY (waits_kind, waits_of, waits_from) REFERENCES queue.step_kind (code, of, purpose_from);
CREATE INDEX step_waiting ON queue.step (waits_kind, waits_of, waits_from) WHERE waits_kind IS NOT NULL;

ALTER TABLE queue.platform_step
  ADD COLUMN waits_kind text GENERATED ALWAYS AS (CASE WHEN state = 'ready' THEN step_kind END) STORED,
  ADD COLUMN waits_of text GENERATED ALWAYS AS (CASE WHEN state = 'ready' THEN 'platform' END) STORED,
  ADD COLUMN waits_from text GENERATED ALWAYS AS (CASE WHEN state = 'ready' THEN 'job' END) STORED,
  ADD CONSTRAINT platform_step_waits_for_kind
    FOREIGN KEY (waits_kind, waits_of, waits_from) REFERENCES queue.step_kind (code, of, purpose_from);
CREATE INDEX platform_step_waiting ON queue.platform_step (waits_kind, waits_of, waits_from) WHERE waits_kind IS NOT NULL;

-- As before, and the three columns may follow the state.
CREATE OR REPLACE FUNCTION platform.step_kept() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- The generated columns are not computed yet in the new row; they follow the firm, the
  -- kind, the purpose and the state.
  written constant text[] :=
    '{due_at,crashes,failures,lease_until,lease_hash,state,failed_code,failed_at,concerns,waits_kind,waits_of,waits_from}';
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF OLD.state = 'failed' THEN
      RAISE EXCEPTION 'a failed step never changes: remove it and queue a new one'
        USING ERRCODE = 'restrict_violation';
    ELSIF to_jsonb(NEW) - written <> to_jsonb(OLD) - written THEN
      RAISE EXCEPTION 'a step keeps its job, its kind, its subject and its purpose: queue a new one'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
-- migrate:down
