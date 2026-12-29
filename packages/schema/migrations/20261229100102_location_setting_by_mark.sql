-- owner: rcm_owner_tables
-- migrate:up
-- The policy asks how far the permission reaches, and no longer only whether it is held
-- (LD 213). For the firm as a whole that is asked once a statement; else for the practice of
-- each row, and a row without one is of the firm.
ALTER POLICY rcm_application_select ON identity.location_setting
  USING (firm_id = (select platform.scope_firm()) and ((select platform.scope_reaches('firm.location.manage', null)) or platform.scope_reaches('firm.location.manage', practice_id)) and (select platform.scope_is_of_staff()));
-- migrate:down
