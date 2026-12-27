-- owner: rcm_owner_tables
-- migrate:up
-- The kinds of step that the code can run, as the last release left them (record 014).
-- Whoever queues a step names its kind and its subject; the rest is read here, by the
-- functions of rcm_owner_queue alone. One step of a release writes the list, acting as its
-- owner, and no role that logs in holds a right on it. The kind of a step is no reference to
-- it: a failed step is kept for 90 days, and its kind may be gone by then.
CREATE TABLE queue.step_kind (
  code text PRIMARY KEY CONSTRAINT step_kind_code CHECK (code ~ '^[a-z][a-z0-9_.]{0,62}$'),
  -- A step of a firm's job, or of a run of the platform.
  of text NOT NULL CONSTRAINT step_kind_of CHECK (of IN ('firm', 'platform')),
  class text NOT NULL CONSTRAINT step_kind_class CHECK (class IN ('interactive', 'normal', 'bulk', 'import', 'reading')),
  runtime text NOT NULL CONSTRAINT step_kind_runtime CHECK (runtime IN ('none', 'node', 'python')),
  -- A word of this list, and no reference to a role of the database.
  role text NOT NULL CONSTRAINT step_kind_role CHECK (
    role IN ('job_interactive', 'job_normal', 'job_platform', 'job_bulk', 'import')),
  max_crashes smallint NOT NULL CONSTRAINT step_kind_max_crashes CHECK (max_crashes BETWEEN 1 AND 20),
  max_failures smallint NOT NULL CONSTRAINT step_kind_max_failures CHECK (max_failures BETWEEN 1 AND 20),
  -- Of the job, or of the step itself: only for the steps of an agent's run.
  purpose_from text NOT NULL CONSTRAINT step_kind_purpose_from CHECK (purpose_from IN ('job', 'step')),
  -- The durable row that the step locks and tests before its effect: its table and the
  -- column that finds it.
  owner_table text NOT NULL CONSTRAINT step_kind_owner_table CHECK (
    owner_table ~ '^[a-z][a-z0-9_]{0,62}\.[a-z][a-z0-9_]{0,62}$'),
  owner_key text NOT NULL CONSTRAINT step_kind_owner_key CHECK (owner_key ~ '^[a-z][a-z0-9_]{0,62}$'),
  -- The commit that shipped the row as it stands.
  release text NOT NULL CONSTRAINT step_kind_release CHECK (release ~ '^[0-9a-f]{7,40}$'),
  CONSTRAINT step_kind_of_platform CHECK ((of = 'platform') = (role = 'job_platform')),
  CONSTRAINT step_kind_purpose_of_platform CHECK (of = 'firm' OR purpose_from = 'job'),
  CONSTRAINT step_kind_import CHECK ((class = 'import') = (role = 'import')),
  CONSTRAINT step_kind_reading CHECK (class <> 'reading' OR runtime <> 'none')
);
GRANT SELECT ON queue.step_kind TO rcm_owner_queue;
-- migrate:down
