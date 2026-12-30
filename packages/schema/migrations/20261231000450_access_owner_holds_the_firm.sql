-- owner: rcm_owner_tables
-- migrate:up
-- The lock of the firm's row, for which PostgreSQL asks the right to update a column of it. No
-- function of the owner uses it for anything else.
CREATE POLICY rcm_owner_access_update ON identity.firm FOR UPDATE TO rcm_owner_access USING (id = (select platform.scope_firm())) WITH CHECK (id = (select platform.scope_firm()));
GRANT UPDATE (version) ON identity.firm TO rcm_owner_access;
-- migrate:down
