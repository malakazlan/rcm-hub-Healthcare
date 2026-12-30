-- owner: rcm_owner_tables
-- migrate:up
-- One more cause of an end: a sign-in over a session of the same account ends that session
-- (record 004 point 7).
ALTER TABLE identity.session
  DROP CONSTRAINT session_end_cause,
  ADD CONSTRAINT session_end_cause CHECK (end_cause IN (
    'signed_out', 'ended_by_self', 'ended_by_administrator', 'idle_limit', 'absolute_limit',
    'credential_change', 'account_suspended', 'account_deactivated', 'operator_end',
    'before_causes', 'signed_in_again')) NOT VALID;
-- migrate:down
