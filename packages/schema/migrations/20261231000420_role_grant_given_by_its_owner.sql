-- owner: rcm_owner_tables
-- migrate:up
CREATE POLICY rcm_owner_access_insert ON identity.role_grant FOR INSERT TO rcm_owner_access WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT INSERT ON identity.role_grant TO rcm_owner_access;
-- migrate:down
