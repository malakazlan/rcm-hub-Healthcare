-- owner: rcm_owner_tables
-- migrate:up
-- A reader opens a notice that was told to them (FR-P5-002): the owner of the functions of
-- notices marks a delivery of the firm of the scope, and writes nothing else of one.
CREATE POLICY rcm_owner_notice_update ON notice.delivery FOR UPDATE TO rcm_owner_notice USING (firm_id = (select platform.scope_firm())) WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT UPDATE (state, opened_at, version) ON notice.delivery TO rcm_owner_notice;
-- migrate:down
