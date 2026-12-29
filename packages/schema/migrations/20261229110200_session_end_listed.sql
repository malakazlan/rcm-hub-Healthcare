-- owner: rcm_owner_tables
-- migrate:up
-- With the check of the table on `ended_at`: a session that has ended has a cause and a time,
-- and an active one has neither.
ALTER TABLE identity.session
  ADD CONSTRAINT session_cause_of_its_end CHECK ((state = 'ended') = (end_cause IS NOT NULL)) NOT VALID,
  ADD CONSTRAINT session_end_cause CHECK (end_cause IN (
    'signed_out', 'ended_by_self', 'ended_by_administrator', 'idle_limit', 'absolute_limit',
    'credential_change', 'account_suspended', 'account_deactivated', 'operator_end',
    'before_causes')) NOT VALID,
  ADD CONSTRAINT session_sign_in_method CHECK (
    sign_in_method IN ('passkey', 'password_and_factor', 'recovery')) NOT VALID,
  ADD CONSTRAINT session_device_type CHECK (
    device_type IN ('desktop', 'phone', 'tablet', 'unknown')) NOT VALID,
  ADD CONSTRAINT session_device_hash CHECK (pg_catalog.length(device_hash) = 32) NOT VALID,
  ADD CONSTRAINT session_approximate_location CHECK (
    pg_catalog.length(approximate_location) <= 120) NOT VALID;
-- migrate:down
