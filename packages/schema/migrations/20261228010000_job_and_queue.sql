-- owner: rcm_owner_tables
-- migrate:up
-- The tables that background work stands on (record 014). A step opens a scope without a
-- person's session, so whoever could write a row here could open the scope of another user:
-- no role that logs in holds a right on any of them. Their one door is the functions of
-- rcm_owner_queue, whose policies show every firm: the conditions of those functions are
-- the wall.
GRANT USAGE ON SCHEMA identity TO rcm_owner_queue;
CREATE SCHEMA queue;
GRANT USAGE ON SCHEMA queue TO rcm_owner_queue;

-- One unit of work that a person started or set up. It carries the scope of its steps.
CREATE TABLE identity.job (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  started_by uuid NOT NULL,
  -- The name of an operation, by its form. It is no reference: a job is kept for a year
  -- after its end, and a release may take an operation away before that.
  purpose text NOT NULL CONSTRAINT job_purpose CHECK (
    purpose ~ '^[a-z][a-z0-9_]{0,31}(\.[a-z][a-z0-9_]{0,31}){1,3}$'
    AND purpose !~ '__' AND pg_catalog.length(purpose) <= 80),
  all_practices boolean NOT NULL,
  practice_count integer NOT NULL CONSTRAINT job_practice_count CHECK (practice_count BETWEEN 0 AND 100000),
  -- False while the practices are not known yet.
  practices_resolved boolean NOT NULL,
  step text CONSTRAINT job_step CHECK (pg_catalog.length(step) BETWEEN 1 AND 80),
  -- Counts and nothing else: a number for each kind, or for a kind the numbers of what is
  -- done and to do. A kind is named by a code, so that no name holds words.
  progress jsonb CONSTRAINT job_progress CHECK (
    pg_catalog.jsonb_typeof(progress) = 'object' AND pg_catalog.octet_length(progress::text) <= 4000
    AND NOT pg_catalog.jsonb_path_exists(progress,
          'strict $.* ? (@.type() <> "number" && @.type() <> "object")')
    AND NOT pg_catalog.jsonb_path_exists(progress,
          'strict $.* ? (@.type() == "object").* ? (@.type() <> "number")')
    AND NOT pg_catalog.jsonb_path_exists(progress,
          'strict $.keyvalue() ? (!(@.key like_regex "^[a-z][a-z0-9_]{0,62}$"))')
    AND NOT pg_catalog.jsonb_path_exists(progress,
          'strict $.* ? (@.type() == "object").keyvalue() ? (!(@.key like_regex "^[a-z][a-z0-9_]{0,62}$"))')),
  state text NOT NULL CONSTRAINT job_state CHECK (state IN ('queued', 'running', 'done', 'failed', 'stopped')),
  end_cause text CONSTRAINT job_end_cause CHECK (
    end_cause IN ('user_gone', 'right_gone', 'practice_archived', 'import_reversed')),
  finished_at timestamp with time zone CONSTRAINT job_finished_at CHECK (
    finished_at >= '2000-01-01 00:00:00+00' AND finished_at < '2100-01-01 00:00:00+00'),
  -- The job that this one goes on with, after another person took it over.
  takes_over_id uuid,
  created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now() CONSTRAINT job_created_at CHECK (
    created_at >= '2000-01-01 00:00:00+00' AND created_at < '2100-01-01 00:00:00+00'),
  CONSTRAINT job_end_cause_of_stopped CHECK ((state = 'stopped') = (end_cause IS NOT NULL)),
  CONSTRAINT job_finished CHECK ((state IN ('done', 'failed', 'stopped')) = (finished_at IS NOT NULL)),
  CONSTRAINT job_takes_over_itself CHECK (takes_over_id <> id),
  UNIQUE (firm_id, id),
  CONSTRAINT job_started_by
    FOREIGN KEY (firm_id, started_by) REFERENCES identity.account (firm_id, id),
  CONSTRAINT job_takes_over
    FOREIGN KEY (firm_id, takes_over_id) REFERENCES identity.job (firm_id, id)
);
-- A job that goes away is looked for here by the reference of the one that took it over.
CREATE INDEX job_taken_over ON identity.job (firm_id, takes_over_id) WHERE takes_over_id IS NOT NULL;
ALTER TABLE identity.job ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_queue_select ON identity.job FOR SELECT TO rcm_owner_queue USING (true);
CREATE POLICY rcm_owner_scope_select ON identity.job FOR SELECT TO rcm_owner_scope USING (true);
CREATE POLICY rcm_owner_queue_insert ON identity.job FOR INSERT TO rcm_owner_queue WITH CHECK (true);
CREATE POLICY rcm_owner_queue_update ON identity.job FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_queue_delete ON identity.job FOR DELETE TO rcm_owner_queue USING (true);
GRANT SELECT ON identity.job TO rcm_owner_queue;
GRANT SELECT ON identity.job TO rcm_owner_scope;
GRANT INSERT ON identity.job TO rcm_owner_queue;
GRANT UPDATE ON identity.job TO rcm_owner_queue;
GRANT DELETE ON identity.job TO rcm_owner_queue;

-- The practices that a job concerns, by name.
CREATE TABLE identity.job_practice (
  firm_id uuid NOT NULL,
  job_id uuid NOT NULL,
  practice_id uuid NOT NULL,
  PRIMARY KEY (firm_id, job_id, practice_id),
  CONSTRAINT job_practice_job
    FOREIGN KEY (firm_id, job_id) REFERENCES identity.job (firm_id, id),
  CONSTRAINT job_practice_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id)
);
-- And a practice that goes away by the reference of the jobs.
CREATE INDEX job_practice_of_practice ON identity.job_practice (firm_id, practice_id);
ALTER TABLE identity.job_practice ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_queue_select ON identity.job_practice FOR SELECT TO rcm_owner_queue USING (true);
CREATE POLICY rcm_owner_queue_insert ON identity.job_practice FOR INSERT TO rcm_owner_queue WITH CHECK (true);
CREATE POLICY rcm_owner_queue_update ON identity.job_practice FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_queue_delete ON identity.job_practice FOR DELETE TO rcm_owner_queue USING (true);
GRANT SELECT ON identity.job_practice TO rcm_owner_queue;
GRANT INSERT ON identity.job_practice TO rcm_owner_queue;
GRANT UPDATE ON identity.job_practice TO rcm_owner_queue;
GRANT DELETE ON identity.job_practice TO rcm_owner_queue;

-- A run of the platform itself, which no person started. The list of runs is fixed.
CREATE TABLE identity.platform_job (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  purpose text NOT NULL CONSTRAINT platform_job_purpose CHECK (purpose IN (
    'find_due_jobs', 'audit_sealing', 'identity_expiry', 'notices_and_timers', 'module_expiries',
    'summaries_and_money_check', 'count_affected_claims', 'deletion', 'reapply_deletions',
    'rescan_files', 'metering', 'health_check')),
  -- What a run is found by, so that it is opened once.
  run_key bytea NOT NULL UNIQUE CONSTRAINT platform_job_run_key CHECK (pg_catalog.octet_length(run_key) = 32),
  concerned_firm_id uuid REFERENCES identity.firm (id)
    CONSTRAINT platform_job_concerned_firm CHECK (concerned_firm_id <> '00000000-0000-0000-0000-000000000000'),
  step text CONSTRAINT platform_job_step CHECK (pg_catalog.length(step) BETWEEN 1 AND 80),
  state text NOT NULL CONSTRAINT platform_job_state CHECK (state IN ('queued', 'running', 'done', 'failed', 'stopped')),
  -- True for a run that the schedule starts again by itself.
  recurring boolean NOT NULL,
  finished_at timestamp with time zone CONSTRAINT platform_job_finished_at CHECK (
    finished_at >= '2000-01-01 00:00:00+00' AND finished_at < '2100-01-01 00:00:00+00'),
  created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now() CONSTRAINT platform_job_created_at CHECK (
    created_at >= '2000-01-01 00:00:00+00' AND created_at < '2100-01-01 00:00:00+00'),
  -- The firm, or zeros for none: never empty, so that a step can refer to it always.
  concerns uuid NOT NULL GENERATED ALWAYS AS (coalesce(concerned_firm_id, '00000000-0000-0000-0000-000000000000'::uuid)) STORED,
  CONSTRAINT platform_job_finished CHECK ((state IN ('done', 'failed', 'stopped')) = (finished_at IS NOT NULL)),
  UNIQUE (id, concerns)
);
ALTER TABLE identity.platform_job ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_queue_select ON identity.platform_job FOR SELECT TO rcm_owner_queue USING (true);
CREATE POLICY rcm_owner_scope_select ON identity.platform_job FOR SELECT TO rcm_owner_scope USING (true);
CREATE POLICY rcm_owner_queue_insert ON identity.platform_job FOR INSERT TO rcm_owner_queue WITH CHECK (true);
CREATE POLICY rcm_owner_queue_update ON identity.platform_job FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_queue_delete ON identity.platform_job FOR DELETE TO rcm_owner_queue USING (true);
GRANT SELECT ON identity.platform_job TO rcm_owner_queue;
GRANT SELECT ON identity.platform_job TO rcm_owner_scope;
GRANT INSERT ON identity.platform_job TO rcm_owner_queue;
GRANT UPDATE ON identity.platform_job TO rcm_owner_queue;
GRANT DELETE ON identity.platform_job TO rcm_owner_queue;

-- The steps of the jobs of firms that wait or have failed. A finished one is removed.
CREATE TABLE queue.step (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  job_id uuid NOT NULL,
  class text NOT NULL CONSTRAINT step_class CHECK (class IN ('interactive', 'normal', 'bulk', 'import', 'reading')),
  -- The child program that the step needs. A word for none, and not an empty value: only
  -- then does the index give a firm's next steps in their order.
  runtime text NOT NULL CONSTRAINT step_runtime CHECK (runtime IN ('none', 'node', 'python')),
  step_kind text NOT NULL CONSTRAINT step_step_kind CHECK (step_kind ~ '^[a-z][a-z0-9_.]{0,62}$'),
  -- The operation of a step of an agent's run; the steps of every other job have none.
  purpose text CONSTRAINT step_purpose CHECK (
    purpose ~ '^[a-z][a-z0-9_]{0,31}(\.[a-z][a-z0-9_]{0,31}){1,3}$'
    AND purpose !~ '__' AND pg_catalog.length(purpose) <= 80),
  subject_kind text NOT NULL CONSTRAINT step_subject_kind CHECK (subject_kind ~ '^[a-z][a-z0-9_.]{0,62}$'),
  subject_id uuid NOT NULL,
  step_key bytea NOT NULL CONSTRAINT step_step_key CHECK (pg_catalog.octet_length(step_key) = 32),
  -- Lower first.
  priority smallint NOT NULL CONSTRAINT step_priority CHECK (priority BETWEEN 0 AND 9),
  due_at timestamp with time zone NOT NULL CONSTRAINT step_due_at CHECK (
    due_at >= '2000-01-01 00:00:00+00' AND due_at < '2100-01-01 00:00:00+00'),
  enqueued_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now() CONSTRAINT step_enqueued_at CHECK (
    enqueued_at >= '2000-01-01 00:00:00+00' AND enqueued_at < '2100-01-01 00:00:00+00'),
  -- A take that never came to its end, and an error of the step: counted apart. How many of
  -- each are allowed is stated by whoever writes the row, so neither has a default.
  crashes smallint NOT NULL,
  failures smallint NOT NULL,
  max_crashes smallint NOT NULL CONSTRAINT step_max_crashes CHECK (max_crashes BETWEEN 1 AND 20),
  max_failures smallint NOT NULL CONSTRAINT step_max_failures CHECK (max_failures BETWEEN 1 AND 20),
  lease_until timestamp with time zone CONSTRAINT step_lease_until CHECK (
    lease_until >= '2000-01-01 00:00:00+00' AND lease_until < '2100-01-01 00:00:00+00'),
  -- The SHA-256 of the token, which is handed out once and stands nowhere.
  lease_hash bytea CONSTRAINT step_lease_hash CHECK (pg_catalog.octet_length(lease_hash) = 32),
  state text NOT NULL CONSTRAINT step_state CHECK (state IN ('ready', 'failed')),
  failed_code text CONSTRAINT step_failed_code CHECK (failed_code ~ '^[a-z][a-z0-9_]{0,62}$'),
  failed_at timestamp with time zone CONSTRAINT step_failed_at CHECK (
    failed_at >= '2000-01-01 00:00:00+00' AND failed_at < '2100-01-01 00:00:00+00'),
  CONSTRAINT step_crashes CHECK (crashes BETWEEN 0 AND max_crashes),
  CONSTRAINT step_failures CHECK (failures BETWEEN 0 AND max_failures),
  CONSTRAINT step_lease CHECK ((lease_until IS NULL) = (lease_hash IS NULL)),
  CONSTRAINT step_failed_with_code CHECK ((state = 'failed') = (failed_code IS NOT NULL)),
  CONSTRAINT step_failed_with_instant CHECK ((state = 'failed') = (failed_at IS NOT NULL)),
  CONSTRAINT step_failed_without_lease CHECK (state = 'ready' OR lease_until IS NULL),
  CONSTRAINT step_key_of_job UNIQUE (firm_id, job_id, step_key),
  CONSTRAINT step_job FOREIGN KEY (firm_id, job_id) REFERENCES identity.job (firm_id, id)
);
CREATE INDEX step_ready ON queue.step (class, runtime, firm_id, priority, due_at) WHERE state = 'ready';
ALTER TABLE queue.step ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_queue_select ON queue.step FOR SELECT TO rcm_owner_queue USING (true);
CREATE POLICY rcm_owner_queue_insert ON queue.step FOR INSERT TO rcm_owner_queue WITH CHECK (true);
CREATE POLICY rcm_owner_queue_update ON queue.step FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_queue_delete ON queue.step FOR DELETE TO rcm_owner_queue USING (true);
GRANT SELECT ON queue.step TO rcm_owner_queue;
GRANT INSERT ON queue.step TO rcm_owner_queue;
GRANT UPDATE ON queue.step TO rcm_owner_queue;
GRANT DELETE ON queue.step TO rcm_owner_queue;

-- The steps of the runs of the platform. A step is of the firm that its job concerns, and
-- of none where the job concerns none: the reference holds both.
CREATE TABLE queue.platform_step (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid REFERENCES identity.firm (id)
    CONSTRAINT platform_step_firm CHECK (firm_id <> '00000000-0000-0000-0000-000000000000'),
  platform_job_id uuid NOT NULL,
  class text NOT NULL CONSTRAINT platform_step_class CHECK (class IN ('interactive', 'normal', 'bulk', 'import', 'reading')),
  -- The child program that the step needs. A word for none, and not an empty value: only
  -- then does the index give a firm's next steps in their order.
  runtime text NOT NULL CONSTRAINT platform_step_runtime CHECK (runtime IN ('none', 'node', 'python')),
  step_kind text NOT NULL CONSTRAINT platform_step_step_kind CHECK (step_kind ~ '^[a-z][a-z0-9_.]{0,62}$'),
  subject_kind text NOT NULL CONSTRAINT platform_step_subject_kind CHECK (subject_kind ~ '^[a-z][a-z0-9_.]{0,62}$'),
  subject_id uuid NOT NULL,
  step_key bytea NOT NULL CONSTRAINT platform_step_step_key CHECK (pg_catalog.octet_length(step_key) = 32),
  -- Lower first.
  priority smallint NOT NULL CONSTRAINT platform_step_priority CHECK (priority BETWEEN 0 AND 9),
  due_at timestamp with time zone NOT NULL CONSTRAINT platform_step_due_at CHECK (
    due_at >= '2000-01-01 00:00:00+00' AND due_at < '2100-01-01 00:00:00+00'),
  enqueued_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now() CONSTRAINT platform_step_enqueued_at CHECK (
    enqueued_at >= '2000-01-01 00:00:00+00' AND enqueued_at < '2100-01-01 00:00:00+00'),
  -- A take that never came to its end, and an error of the step: counted apart. How many of
  -- each are allowed is stated by whoever writes the row, so neither has a default.
  crashes smallint NOT NULL,
  failures smallint NOT NULL,
  max_crashes smallint NOT NULL CONSTRAINT platform_step_max_crashes CHECK (max_crashes BETWEEN 1 AND 20),
  max_failures smallint NOT NULL CONSTRAINT platform_step_max_failures CHECK (max_failures BETWEEN 1 AND 20),
  lease_until timestamp with time zone CONSTRAINT platform_step_lease_until CHECK (
    lease_until >= '2000-01-01 00:00:00+00' AND lease_until < '2100-01-01 00:00:00+00'),
  -- The SHA-256 of the token, which is handed out once and stands nowhere.
  lease_hash bytea CONSTRAINT platform_step_lease_hash CHECK (pg_catalog.octet_length(lease_hash) = 32),
  state text NOT NULL CONSTRAINT platform_step_state CHECK (state IN ('ready', 'failed')),
  failed_code text CONSTRAINT platform_step_failed_code CHECK (failed_code ~ '^[a-z][a-z0-9_]{0,62}$'),
  failed_at timestamp with time zone CONSTRAINT platform_step_failed_at CHECK (
    failed_at >= '2000-01-01 00:00:00+00' AND failed_at < '2100-01-01 00:00:00+00'),
  CONSTRAINT platform_step_crashes CHECK (crashes BETWEEN 0 AND max_crashes),
  CONSTRAINT platform_step_failures CHECK (failures BETWEEN 0 AND max_failures),
  CONSTRAINT platform_step_lease CHECK ((lease_until IS NULL) = (lease_hash IS NULL)),
  CONSTRAINT platform_step_failed_with_code CHECK ((state = 'failed') = (failed_code IS NOT NULL)),
  CONSTRAINT platform_step_failed_with_instant CHECK ((state = 'failed') = (failed_at IS NOT NULL)),
  CONSTRAINT platform_step_failed_without_lease CHECK (state = 'ready' OR lease_until IS NULL),
  concerns uuid NOT NULL GENERATED ALWAYS AS (coalesce(firm_id, '00000000-0000-0000-0000-000000000000'::uuid)) STORED,
  -- The firm is in the key as in every key of a firm's table. It is the same for every step
  -- of a job, so the key is once in a job.
  CONSTRAINT platform_step_key_of_job UNIQUE NULLS NOT DISTINCT (platform_job_id, firm_id, step_key),
  CONSTRAINT platform_step_job
    FOREIGN KEY (platform_job_id, concerns) REFERENCES identity.platform_job (id, concerns)
);
CREATE INDEX platform_step_ready ON queue.platform_step (class, runtime, firm_id, priority, due_at) WHERE state = 'ready';
ALTER TABLE queue.platform_step ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_queue_select ON queue.platform_step FOR SELECT TO rcm_owner_queue USING (true);
CREATE POLICY rcm_owner_queue_insert ON queue.platform_step FOR INSERT TO rcm_owner_queue WITH CHECK (true);
CREATE POLICY rcm_owner_queue_update ON queue.platform_step FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_queue_delete ON queue.platform_step FOR DELETE TO rcm_owner_queue USING (true);
GRANT SELECT ON queue.platform_step TO rcm_owner_queue;
GRANT INSERT ON queue.platform_step TO rcm_owner_queue;
GRANT UPDATE ON queue.platform_step TO rcm_owner_queue;
GRANT DELETE ON queue.platform_step TO rcm_owner_queue;

-- When a class last served a firm: the one served longest ago is next.
CREATE TABLE queue.turn (
  class text NOT NULL CONSTRAINT turn_class CHECK (class IN ('interactive', 'normal', 'bulk', 'import', 'reading')),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  served_at timestamp with time zone NOT NULL CONSTRAINT turn_served_at CHECK (
    served_at >= '2000-01-01 00:00:00+00' AND served_at < '2100-01-01 00:00:00+00'),
  PRIMARY KEY (class, firm_id)
);
ALTER TABLE queue.turn ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_queue_select ON queue.turn FOR SELECT TO rcm_owner_queue USING (true);
CREATE POLICY rcm_owner_queue_insert ON queue.turn FOR INSERT TO rcm_owner_queue WITH CHECK (true);
CREATE POLICY rcm_owner_queue_update ON queue.turn FOR UPDATE TO rcm_owner_queue USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_queue_delete ON queue.turn FOR DELETE TO rcm_owner_queue USING (true);
GRANT SELECT ON queue.turn TO rcm_owner_queue;
GRANT INSERT ON queue.turn TO rcm_owner_queue;
GRANT UPDATE ON queue.turn TO rcm_owner_queue;
GRANT DELETE ON queue.turn TO rcm_owner_queue;

-- What never changes, for every role but a superuser (SR-P2-038). A column that a later
-- release adds is kept too, until its release says otherwise here. The limit: the owner of
-- the tables can switch the triggers off, and the check of the catalogue then says so.
-- None of them refuses a removal: a step goes at its finish, a job after its time, and
-- everything of a firm with the firm.
CREATE FUNCTION platform.job_kept() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  written constant text[] := '{practice_count,practices_resolved,step,progress,state,end_cause,finished_at}';
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF OLD.state IN ('done', 'failed', 'stopped') THEN
      RAISE EXCEPTION 'a finished job never changes again' USING ERRCODE = 'restrict_violation';
    ELSIF to_jsonb(NEW) - written <> to_jsonb(OLD) - written THEN
      RAISE EXCEPTION 'a job keeps its firm, its starter, its purpose and its practices: open a new job' USING ERRCODE = 'restrict_violation';
    ELSIF OLD.state = 'running' AND NEW.state = 'queued' THEN
      RAISE EXCEPTION 'a job that runs is not queued again' USING ERRCODE = 'restrict_violation';
    ELSIF (NEW.practice_count, NEW.practices_resolved) <> (OLD.practice_count, OLD.practices_resolved)
          AND (OLD.practices_resolved OR NOT NEW.practices_resolved) THEN
      RAISE EXCEPTION 'the practices of a job become known once, with their number'
        USING ERRCODE = 'restrict_violation';
    ELSIF NEW.practices_resolved AND NOT OLD.practices_resolved
          AND NEW.practice_count <> (SELECT count(*) FROM identity.job_practice AS p
                                      WHERE p.firm_id = OLD.firm_id AND p.job_id = OLD.id) THEN
      RAISE EXCEPTION 'the number of practices is not that of the rows'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER job_kept BEFORE UPDATE ON identity.job
  FOR EACH ROW EXECUTE FUNCTION platform.job_kept();

-- A job begins queued and with practices that are not known yet: only then are they counted
-- when they become known.
CREATE FUNCTION platform.job_opened() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF NEW.practices_resolved OR NEW.practice_count <> 0 OR NEW.state <> 'queued' THEN
      RAISE EXCEPTION 'a job begins queued, with practices that are not known yet'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER job_opened BEFORE INSERT ON identity.job
  FOR EACH ROW EXECUTE FUNCTION platform.job_opened();

CREATE FUNCTION platform.job_practice_kept() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RAISE EXCEPTION 'a practice of a job is never exchanged: open a new job'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER job_practice_kept BEFORE UPDATE ON identity.job_practice
  FOR EACH ROW EXECUTE FUNCTION platform.job_practice_kept();

-- A job is opened, its practices are added, and then they are known: from there on it is
-- never widened. The job is locked shared, so that who makes them known waits for this row
-- and counts it, or this row waits and is refused. A job that is not there is left to the
-- reference.
CREATE FUNCTION platform.job_practice_added() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  job_of record;
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    SELECT j.practices_resolved, j.state INTO job_of
      FROM identity.job AS j
     WHERE j.firm_id = NEW.firm_id AND j.id = NEW.job_id
       FOR SHARE;
    IF job_of.practices_resolved OR job_of.state IN ('done', 'failed', 'stopped') THEN
      RAISE EXCEPTION 'the practices of this job are known, or it has ended: open a new job'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER job_practice_added BEFORE INSERT ON identity.job_practice
  FOR EACH ROW EXECUTE FUNCTION platform.job_practice_added();

CREATE FUNCTION platform.platform_job_kept() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- The generated column is not computed yet in the new row; it follows the firm.
  written constant text[] := '{step,state,finished_at,concerns}';
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF OLD.state IN ('done', 'failed', 'stopped') THEN
      RAISE EXCEPTION 'a finished job never changes again' USING ERRCODE = 'restrict_violation';
    ELSIF to_jsonb(NEW) - written <> to_jsonb(OLD) - written THEN
      RAISE EXCEPTION 'a platform job keeps its purpose, its key and its firm: open a new one' USING ERRCODE = 'restrict_violation';
    ELSIF OLD.state = 'running' AND NEW.state = 'queued' THEN
      RAISE EXCEPTION 'a job that runs is not queued again' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER platform_job_kept BEFORE UPDATE ON identity.platform_job
  FOR EACH ROW EXECUTE FUNCTION platform.platform_job_kept();

CREATE FUNCTION platform.step_kept() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- The generated column is not computed yet in the new row; it follows the firm.
  written constant text[] :=
    '{due_at,crashes,failures,lease_until,lease_hash,state,failed_code,failed_at,concerns}';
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
CREATE TRIGGER step_kept BEFORE UPDATE ON queue.step
  FOR EACH ROW EXECUTE FUNCTION platform.step_kept();
CREATE TRIGGER platform_step_kept BEFORE UPDATE ON queue.platform_step
  FOR EACH ROW EXECUTE FUNCTION platform.step_kept();
-- migrate:down
