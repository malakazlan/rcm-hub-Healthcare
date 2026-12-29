-- owner: rcm_owner_tables
-- migrate:up
-- How a session was opened, from where and on what, and why it ended (FR-P1-023). All are
-- empty until sign-in writes them. The hash is of a value that the browser keeps.
ALTER TABLE identity.session
  ADD COLUMN sign_in_method text,
  ADD COLUMN source_address inet,
  ADD COLUMN device_type text,
  ADD COLUMN device_hash bytea,
  ADD COLUMN approximate_location text,
  ADD COLUMN end_cause text;
-- migrate:down
