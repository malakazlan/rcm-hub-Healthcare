-- owner: rcm_owner_tables
-- migrate:up
-- How long a firm keeps each kind of document (FR-P4-024): one row for each version, and one
-- of them in force. A kind without a row is kept for the seven years that the product ships.
CREATE TABLE files.retention_rule (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  document_kind text NOT NULL CONSTRAINT retention_rule_document_kind CHECK (
    document_kind IN ('payment_file', 'claim_file', 'spreadsheet', 'clinical_note', 'denial_letter',
                      'insurer_decision', 'authorization_letter', 'signed_statement', 'patient_consent',
                      'insurer_reference_document', 'practice_agreement', 'records_request', 'refund_demand',
                      'platform_document', 'coverage_answer', 'insurer_contract', 'fee_schedule',
                      'schedule_confirmation', 'payment_statement', 'patient_payment', 'other')),
  years integer NOT NULL CONSTRAINT retention_rule_years CHECK (years BETWEEN 1 AND 10),
  version_number integer NOT NULL CONSTRAINT retention_rule_version_number CHECK (version_number > 0),
  previous_years integer CONSTRAINT retention_rule_previous_years CHECK (previous_years BETWEEN 1 AND 10),
  -- Empty for a period that the product shipped.
  changed_by uuid,
  -- The request by which two holders confirmed the period. A longer one takes it over.
  change_request_id uuid,
  in_force_from timestamp with time zone,
  cancelled_by uuid,
  cancelled_at timestamp with time zone,
  state text NOT NULL CONSTRAINT retention_rule_state CHECK (
    state IN ('waiting', 'in_force', 'cancelled', 'replaced')),
  CONSTRAINT retention_rule_in_force CHECK (
    state NOT IN ('in_force', 'replaced') OR in_force_from IS NOT NULL),
  CONSTRAINT retention_rule_cancelled CHECK (
    pg_catalog.num_nonnulls(cancelled_by, cancelled_at) = CASE state WHEN 'cancelled' THEN 2 ELSE 0 END),
  CONSTRAINT retention_rule_version_once UNIQUE (firm_id, document_kind, version_number),
  CONSTRAINT retention_rule_changed_by
    FOREIGN KEY (firm_id, changed_by) REFERENCES identity.account (firm_id, id),
  CONSTRAINT retention_rule_cancelled_by
    FOREIGN KEY (firm_id, cancelled_by) REFERENCES identity.account (firm_id, id)
);
CREATE UNIQUE INDEX retention_rule_in_force_once ON files.retention_rule (firm_id, document_kind)
  WHERE state = 'in_force';
ALTER TABLE files.retention_rule ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.retention_rule FOR SELECT TO rcm_owner_files USING (true);
CREATE POLICY rcm_owner_files_insert ON files.retention_rule FOR INSERT TO rcm_owner_files WITH CHECK (true);
CREATE POLICY rcm_owner_files_update ON files.retention_rule FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_files_delete ON files.retention_rule FOR DELETE TO rcm_owner_files USING (true);
GRANT SELECT ON files.retention_rule TO rcm_owner_files;
GRANT INSERT ON files.retention_rule TO rcm_owner_files;
GRANT UPDATE ON files.retention_rule TO rcm_owner_files;
GRANT DELETE ON files.retention_rule TO rcm_owner_files;

-- What a person holds back from every erasure, and why (FR-P4-105): all of the firm, a practice
-- of it or one document, which the row outlives.
CREATE TABLE files.legal_hold (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  scope_kind text NOT NULL CONSTRAINT legal_hold_scope_kind CHECK (
    scope_kind IN ('firm', 'practice', 'document')),
  practice_id uuid,
  part_id uuid,
  -- The hold on the document that this one was split from.
  copied_from_id uuid,
  -- It can name a patient.
  reason text CONSTRAINT legal_hold_reason CHECK (pg_catalog.length(reason) BETWEEN 1 AND 500),
  set_by uuid NOT NULL,
  set_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  -- The request by which two holders cleared it.
  change_request_id uuid,
  cleared_at timestamp with time zone,
  state text NOT NULL CONSTRAINT legal_hold_state CHECK (state IN ('active', 'cleared')),
  -- What it covers, and nothing beside it.
  CONSTRAINT legal_hold_scope CHECK (
    (practice_id IS NOT NULL) = (scope_kind = 'practice') AND (part_id IS NOT NULL) = (scope_kind = 'document')),
  CONSTRAINT legal_hold_cleared CHECK ((cleared_at IS NOT NULL) = (state = 'cleared')),
  CONSTRAINT legal_hold_of_firm UNIQUE (firm_id, id),
  CONSTRAINT legal_hold_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  CONSTRAINT legal_hold_copied_from
    FOREIGN KEY (firm_id, copied_from_id) REFERENCES files.legal_hold (firm_id, id),
  CONSTRAINT legal_hold_set_by
    FOREIGN KEY (firm_id, set_by) REFERENCES identity.account (firm_id, id)
);
CREATE INDEX legal_hold_active ON files.legal_hold (firm_id, part_id) WHERE state = 'active';
ALTER TABLE files.legal_hold ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_files_select ON files.legal_hold FOR SELECT TO rcm_owner_files USING (true);
CREATE POLICY rcm_owner_files_insert ON files.legal_hold FOR INSERT TO rcm_owner_files WITH CHECK (true);
CREATE POLICY rcm_owner_files_update ON files.legal_hold FOR UPDATE TO rcm_owner_files USING (true) WITH CHECK (true);
CREATE POLICY rcm_owner_files_delete ON files.legal_hold FOR DELETE TO rcm_owner_files USING (true);
GRANT SELECT ON files.legal_hold TO rcm_owner_files;
GRANT INSERT ON files.legal_hold TO rcm_owner_files;
GRANT UPDATE ON files.legal_hold TO rcm_owner_files;
GRANT DELETE ON files.legal_hold TO rcm_owner_files;

-- A version is kept as it was written, whoever writes (FR-P4-104): what it says does not change, it
-- is not deleted, and only one that waits is cancelled or comes into force. Without a request it is
-- not shorter than what it says it replaces, nor, in force, than the version before it, or than the
-- seven years that the product ships where there is none.
CREATE FUNCTION files.retention_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- The period that this one takes the place of; that of the product where there is none.
  was constant integer := coalesce(
    (SELECT r.years FROM files.retention_rule AS r
      WHERE r.firm_id = NEW.firm_id AND r.document_kind = NEW.document_kind AND r.id <> NEW.id
        AND r.state IN ('in_force', 'replaced')
      ORDER BY r.version_number DESC LIMIT 1), 7);
BEGIN
  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE'
         AND ((NEW.firm_id, NEW.document_kind, NEW.years, NEW.version_number, NEW.previous_years)
                IS DISTINCT FROM (OLD.firm_id, OLD.document_kind, OLD.years, OLD.version_number, OLD.previous_years)
              OR (NEW.state <> OLD.state
                  AND (OLD.state, NEW.state) NOT IN (('waiting', 'in_force'), ('waiting', 'cancelled'),
                                                     ('in_force', 'replaced'))))) THEN
    RAISE EXCEPTION 'retention_kept' USING ERRCODE = 'check_violation', CONSTRAINT = 'retention_kept';
  END IF;
  IF NEW.change_request_id IS NULL
     AND (NEW.years < NEW.previous_years OR (NEW.state = 'in_force' AND NEW.years < was)) THEN
    RAISE EXCEPTION 'retention_two_people'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'retention_two_people';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER retention_guard BEFORE INSERT OR UPDATE OR DELETE ON files.retention_rule
  FOR EACH ROW EXECUTE FUNCTION files.retention_guard();

-- A version that was in force has one in its place at the end of the transaction: without one the
-- kind would be back at the seven years, and documents due that are not.
CREATE FUNCTION files.retention_in_force() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM files.retention_rule AS r
                  WHERE r.firm_id = OLD.firm_id AND r.document_kind = OLD.document_kind
                    AND r.state = 'in_force') THEN
    RAISE EXCEPTION 'retention_in_force'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'retention_in_force';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER retention_in_force AFTER UPDATE ON files.retention_rule
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.state = 'in_force')
  EXECUTE FUNCTION files.retention_in_force();

-- One person sets a hold and two clear it, whoever writes the row (FR-P4-106). A copy is cleared
-- once its original is. What a hold covers stays as it was set, and none is deleted: less would be
-- a clearing too.
CREATE FUNCTION files.hold_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE'
         AND (NEW.firm_id, NEW.scope_kind, NEW.practice_id, NEW.part_id, NEW.copied_from_id, NEW.set_by, NEW.set_at)
               IS DISTINCT FROM (OLD.firm_id, OLD.scope_kind, OLD.practice_id, OLD.part_id, OLD.copied_from_id,
                                 OLD.set_by, OLD.set_at)) THEN
    RAISE EXCEPTION 'hold_kept' USING ERRCODE = 'check_violation', CONSTRAINT = 'hold_kept';
  END IF;
  IF NEW.state = 'cleared' AND NEW.change_request_id IS NULL
     AND NOT EXISTS (SELECT FROM files.legal_hold AS h
                      WHERE h.firm_id = NEW.firm_id AND h.id = NEW.copied_from_id AND h.state = 'cleared') THEN
    RAISE EXCEPTION 'hold_two_people' USING ERRCODE = 'check_violation', CONSTRAINT = 'hold_two_people';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER hold_guard BEFORE INSERT OR UPDATE OR DELETE ON files.legal_hold
  FOR EACH ROW EXECUTE FUNCTION files.hold_guard();

-- What an event of the trail may tell of. Neither has to be of a practice.
INSERT INTO audit.record_type (code, of_practice) VALUES ('retention_rule', false), ('legal_hold', false);
-- migrate:down
