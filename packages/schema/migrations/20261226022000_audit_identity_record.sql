-- owner: rcm_owner_tables
-- migrate:up
-- A subject that events name, under the random identifier by which they name it.
CREATE TABLE audit.identity_record (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid,
  internal_identifier uuid NOT NULL,
  subject_type text NOT NULL REFERENCES audit.record_type (code),
  subject_id uuid,
  state text NOT NULL CHECK (state IN ('current', 'retained')),
  erased_at timestamp with time zone,
  UNIQUE (firm_id, internal_identifier),
  UNIQUE (firm_id, subject_type, subject_id),
  CHECK ((subject_id IS NULL) = (erased_at IS NOT NULL))
);
ALTER TABLE audit.identity_record ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_audit_select ON audit.identity_record FOR SELECT TO rcm_owner_audit USING (true);
CREATE POLICY rcm_owner_audit_insert ON audit.identity_record FOR INSERT TO rcm_owner_audit WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT (firm_id, subject_type, subject_id, internal_identifier) ON audit.identity_record TO rcm_owner_audit;
GRANT INSERT ON audit.identity_record TO rcm_owner_audit;
-- migrate:down
