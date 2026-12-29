-- owner: rcm_owner_tables
-- migrate:up
-- The policy asks how far the permission reaches, and no longer only whether it is held
-- (LD 213). Held for the firm it reads every row; held for assigned practices, which is asked
-- of one that the scope holds, the rows of those, and none that is of the firm as a whole. Each
-- question is asked once a statement.
ALTER POLICY rcm_application_select ON identity.location_setting
  USING (firm_id = (select platform.scope_firm()) and ((select platform.scope_reaches('firm.location.manage', null)) or (practice_id is not null and (select platform.scope_reaches('firm.location.manage', coalesce((platform.scope_practices())[1], '00000000-0000-0000-0000-000000000000'))) and ((select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])))) and (select platform.scope_is_of_staff()));
-- migrate:down
