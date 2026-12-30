-- owner: rcm_owner_tables
-- migrate:up
-- They change nothing of a row but its end.
CREATE POLICY rcm_owner_access_update ON identity.role_grant FOR UPDATE TO rcm_owner_access USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT UPDATE (state, ended_at, version) ON identity.role_grant TO rcm_owner_access;
-- migrate:down
