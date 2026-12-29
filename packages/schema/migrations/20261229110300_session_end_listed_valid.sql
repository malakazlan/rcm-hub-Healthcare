-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE identity.session
  VALIDATE CONSTRAINT session_cause_of_its_end,
  VALIDATE CONSTRAINT session_end_cause,
  VALIDATE CONSTRAINT session_sign_in_method,
  VALIDATE CONSTRAINT session_device_type,
  VALIDATE CONSTRAINT session_device_hash,
  VALIDATE CONSTRAINT session_approximate_location;
-- migrate:down
