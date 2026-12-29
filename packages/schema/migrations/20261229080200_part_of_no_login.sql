-- owner: rcm_owner_tables
-- migrate:up
-- A document is read and changed by the functions of its owner alone (SR-P4-029, FR-P4-130):
-- no role that logs in keeps a right on it, and the conditions of those functions are the wall.
REVOKE SELECT ON files.part FROM rcm_application;
DROP POLICY rcm_application_select ON files.part;
DROP POLICY rcm_owner_files_insert ON files.part;
CREATE POLICY rcm_owner_files_insert ON files.part FOR INSERT TO rcm_owner_files WITH CHECK (true);
-- migrate:down
