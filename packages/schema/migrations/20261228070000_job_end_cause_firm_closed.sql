-- owner: rcm_owner_tables
-- migrate:up
-- A job is also stopped because its firm was closed. The check is exchanged in one statement,
-- so that no row is written between the two; the next file reads the rows that are there.
ALTER TABLE identity.job
  DROP CONSTRAINT job_end_cause,
  ADD CONSTRAINT job_end_cause CHECK (
    end_cause IN ('user_gone', 'right_gone', 'practice_archived', 'import_reversed', 'firm_closed')) NOT VALID;
-- migrate:down
