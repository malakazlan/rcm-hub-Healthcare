-- owner: rcm_owner_tables
-- migrate:up
-- The policy of the role that logs in keeps its condition and gets one more: the scope is of
-- the staff (20261229015000). It is changed where it stands, so the table is at no moment
-- without it, and whoever reads the table meets the old condition or the new one.
ALTER POLICY rcm_application_select ON identity.practice_assignment
  USING (firm_id = (select platform.scope_firm()) and (select platform.scope_has('practice.assign')) and (select platform.scope_is_of_staff()));
-- migrate:down
