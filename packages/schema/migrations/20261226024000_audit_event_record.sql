-- owner: rcm_owner_tables
-- migrate:up
-- The further records of an event: those of a list page, or the patients of an export.
CREATE TABLE audit.event_record (
  event_id uuid NOT NULL,
  position integer NOT NULL CHECK (position > 0),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid,
  record_type text NOT NULL REFERENCES audit.record_type (code),
  record_identifier uuid NOT NULL,
  patient_identifier uuid,
  PRIMARY KEY (firm_id, event_id, position)
) PARTITION BY RANGE (event_id);
ALTER TABLE audit.event_record ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_audit_insert ON audit.event_record FOR INSERT TO rcm_owner_audit WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT INSERT ON audit.event_record TO rcm_owner_audit;
-- migrate:down
