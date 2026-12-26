-- owner: rcm_owner_tables
-- migrate:up
-- The events that wait for their seal.
CREATE TABLE audit.event_unsealed (
  event_id uuid NOT NULL,
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  occurred_at timestamp with time zone NOT NULL,
  PRIMARY KEY (firm_id, event_id)
);
ALTER TABLE audit.event_unsealed ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_audit_insert ON audit.event_unsealed FOR INSERT TO rcm_owner_audit WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT INSERT ON audit.event_unsealed TO rcm_owner_audit;
-- migrate:down
