-- owner: rcm_owner_tables
-- migrate:up
-- The lock of an account's row, for which PostgreSQL asks the right to update a column of it. No
-- function of the owner uses it for anything else.
CREATE POLICY rcm_owner_access_update ON identity.account FOR UPDATE TO rcm_owner_access USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT UPDATE (version) ON identity.account TO rcm_owner_access;
-- migrate:down
