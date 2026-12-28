-- owner: rcm_owner_tables
-- migrate:up
-- The policies of the roles that log in keep their conditions and get one more: the scope is
-- of the staff (20261229015000). Each is changed where it stands, so the table is at no moment
-- without it, and whoever reads the table meets the old condition or the new one.
ALTER POLICY rcm_application_select ON files.stored_object
  USING (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])) and (select platform.scope_is_of_staff()));
ALTER POLICY rcm_application_insert ON files.stored_object
  WITH CHECK (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])) and (select platform.scope_is_of_staff()));
ALTER POLICY rcm_application_update ON files.stored_object
  USING (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])) and (select platform.scope_is_of_staff()))
  WITH CHECK (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])) and (select platform.scope_is_of_staff()));
-- migrate:down
