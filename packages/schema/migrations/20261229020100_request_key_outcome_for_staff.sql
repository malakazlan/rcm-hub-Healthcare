-- owner: rcm_owner_tables
-- migrate:up
-- The policies of the roles that log in keep their conditions and get one more: the scope is
-- of the staff (20261229010000). Each is changed where it stands, so the table is at no moment
-- without it, and whoever reads the table meets the old condition or the new one.
ALTER POLICY rcm_application_select ON platform.request_key_outcome
  USING (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account()) and (select platform.scope_is_of_staff()));
ALTER POLICY rcm_application_insert ON platform.request_key_outcome
  WITH CHECK (firm_id = (select platform.scope_firm()) and account_id = (select platform.scope_account()) and (select platform.scope_is_of_staff()));
-- migrate:down
