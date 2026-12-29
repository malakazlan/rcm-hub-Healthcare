-- owner: rcm_owner_tables
-- migrate:up
-- The policy asks how far the permission reaches, and no longer only whether it is held
-- (LD 213). A grant is of no practice, so only the mark of the firm reaches one.
ALTER POLICY rcm_application_select ON identity.role_grant
  USING (firm_id = (select platform.scope_firm()) and (select platform.scope_reaches('user.role.assign', null)) and (select platform.scope_is_of_staff()));
-- migrate:down
