-- owner: rcm_owner_audit
-- migrate:up
-- The identifier by which events name a subject of the scope's firm: the one it has, or a
-- new random one. Two callers that name a new subject at once end with one identifier:
-- the second waits for the first at the unique index, then reads what the first wrote.
CREATE FUNCTION platform.audit_identifier(firm uuid, practice uuid, kind text, subject uuid)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  found uuid;
BEGIN
  IF subject IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO audit.identity_record AS r
         (firm_id, practice_id, internal_identifier, subject_type, subject_id, state)
  VALUES (firm, practice, gen_random_uuid(), kind, subject, 'current')
  ON CONFLICT (firm_id, subject_type, subject_id) DO NOTHING;
  SELECT r.internal_identifier INTO STRICT found
    FROM audit.identity_record AS r
   WHERE r.firm_id = firm AND r.subject_type = kind AND r.subject_id = subject;
  RETURN found;
END
$$;

-- The one writer of audit events (record 005, FR-P3-004, FR-P3-005). Which firm and who
-- acted come from the signed scope, never from the caller.
CREATE FUNCTION platform.audit_append(
  action text, outcome text,
  practice uuid DEFAULT NULL, record_type text DEFAULT NULL, record uuid DEFAULT NULL,
  patient uuid DEFAULT NULL, page_number integer DEFAULT NULL, records jsonb DEFAULT NULL,
  version_before integer DEFAULT NULL, version_after integer DEFAULT NULL,
  content_hash bytea DEFAULT NULL, second_person uuid DEFAULT NULL,
  reason_code text DEFAULT NULL, record_count integer DEFAULT NULL, detail jsonb DEFAULT NULL,
  session uuid DEFAULT NULL, source_address inet DEFAULT NULL, country text DEFAULT NULL
) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
-- The names of the arguments are names of columns too. A name without its owner is the
-- column's, so every argument is written with the name of the function.
#variable_conflict use_column
<<append>>
DECLARE
  firm constant uuid := platform.scope_firm();
  event constant uuid := uuidv7();
  moment constant timestamp with time zone := clock_timestamp();
  uuid_text constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  listed record;
  part record;
  part_practice uuid;
  parts integer := 0;
BEGIN
  IF append.firm IS NULL THEN
    RAISE EXCEPTION 'an audit event is written under a scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT a.class, a.detail_keys INTO listed FROM audit.action AS a WHERE a.code = audit_append.action;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the action is not on the list' USING ERRCODE = 'foreign_key_violation';
  END IF;
  -- A practice: one of the scope's firm, which the scope holds.
  IF audit_append.practice IS NOT NULL AND NOT (
       EXISTS (SELECT FROM identity.practice AS p
                WHERE p.firm_id = append.firm AND p.id = audit_append.practice)
       AND (platform.scope_all() OR audit_append.practice = ANY (platform.scope_practices()))) THEN
    RAISE EXCEPTION 'the practice is not one of the scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (audit_append.record IS NULL) <> (audit_append.record_type IS NULL)
     OR (audit_append.patient IS NOT NULL
         AND (audit_append.record IS NULL OR audit_append.practice IS NULL))
     OR (audit_append.practice IS NULL
         AND EXISTS (SELECT FROM audit.record_type AS t
                      WHERE t.code = audit_append.record_type AND t.of_practice)) THEN
    RAISE EXCEPTION 'a record has its type, a patient its record, and both their practice'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The further values: under the names the action lists. What a value may be is the
  -- check of the column.
  IF audit_append.detail IS NOT NULL AND (
       jsonb_typeof(audit_append.detail) IS DISTINCT FROM 'object'
       OR EXISTS (SELECT FROM jsonb_object_keys(audit_append.detail) AS given (key)
                   WHERE given.key <> ALL (append.listed.detail_keys))) THEN
    RAISE EXCEPTION 'the further values are not those of the action'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The further records: a list, each with its type and key and nothing unnamed.
  IF audit_append.records IS NOT NULL AND (
       jsonb_typeof(audit_append.records) IS DISTINCT FROM 'array'
       OR jsonb_array_length(audit_append.records)
            > CASE WHEN append.listed.class = 'export' THEN 10000 ELSE 100 END
       OR EXISTS (
            SELECT FROM jsonb_array_elements(audit_append.records) AS given (one)
             WHERE jsonb_typeof(given.one) IS DISTINCT FROM 'object'
                OR NOT given.one ?& ARRAY['type', 'id']
                OR EXISTS (SELECT FROM jsonb_each(given.one) AS field
                            WHERE field.key <> ALL (ARRAY['type', 'id', 'patient', 'practice'])
                               OR jsonb_typeof(field.value) <> 'string'
                               OR (field.key <> 'type'
                                   AND (field.value #>> '{}') !~ append.uuid_text)))) THEN
    RAISE EXCEPTION 'the further records are not a list of records'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  FOR part IN
    SELECT given.position::integer AS position, given.one ->> 'type' AS kind,
           (given.one ->> 'id')::uuid AS subject, (given.one ->> 'patient')::uuid AS patient,
           (given.one ->> 'practice')::uuid AS practice
      FROM jsonb_array_elements(coalesce(audit_append.records, '[]')) WITH ORDINALITY
           AS given (one, position)
     ORDER BY given.position
  LOOP
    IF part.practice IS NOT NULL AND NOT (
         EXISTS (SELECT FROM identity.practice AS p
                  WHERE p.firm_id = append.firm AND p.id = part.practice)
         AND (platform.scope_all() OR part.practice = ANY (platform.scope_practices()))) THEN
      RAISE EXCEPTION 'the practice of a record is not one of the scope'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- A record of a practice that names none is of the practice of the event.
    part_practice := part.practice;
    IF part_practice IS NULL
       AND (part.patient IS NOT NULL
            OR EXISTS (SELECT FROM audit.record_type AS t
                        WHERE t.code = part.kind AND t.of_practice)) THEN
      part_practice := audit_append.practice;
      IF part_practice IS NULL THEN
        RAISE EXCEPTION 'a record of a practice names its practice'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    INSERT INTO audit.event_record
           (event_id, position, firm_id, practice_id, record_type, record_identifier,
            patient_identifier)
    VALUES (append.event, part.position, append.firm, part_practice, part.kind,
            platform.audit_identifier(append.firm, part_practice, part.kind, part.subject),
            platform.audit_identifier(append.firm, part_practice, 'patient', part.patient));
    parts := parts + 1;
  END LOOP;

  INSERT INTO audit.event
         (id, firm_id, practice_id, practice_identifier, occurred_at, actor_identifier,
          on_behalf, action, record_type, record_identifier, patient_identifier, page_number,
          outcome, session_id, source_address, country, reason_code, record_version_before,
          record_version_after, content_hash, second_person_identifier, record_count,
          part_count, detail)
  VALUES (append.event, append.firm, audit_append.practice,
          platform.audit_identifier(append.firm, audit_append.practice, 'practice',
                                    audit_append.practice),
          append.moment,
          platform.audit_identifier(append.firm, NULL, 'account', platform.scope_account()),
          CASE WHEN platform.scope_origin() = 'agent' THEN 'agent' ELSE 'none' END,
          audit_append.action, audit_append.record_type,
          platform.audit_identifier(append.firm, audit_append.practice,
                                    audit_append.record_type, audit_append.record),
          platform.audit_identifier(append.firm, audit_append.practice, 'patient',
                                    audit_append.patient),
          audit_append.page_number, audit_append.outcome, audit_append.session,
          audit_append.source_address, audit_append.country, audit_append.reason_code,
          audit_append.version_before, audit_append.version_after, audit_append.content_hash,
          platform.audit_identifier(append.firm, NULL, 'account', audit_append.second_person),
          audit_append.record_count, append.parts, audit_append.detail);
  INSERT INTO audit.event_unsealed (event_id, firm_id, occurred_at)
  VALUES (append.event, append.firm, append.moment);
  RETURN append.event;
END
$$;
GRANT EXECUTE ON FUNCTION platform.audit_append(
  text, text, uuid, text, uuid, uuid, integer, jsonb, integer, integer, bytea, uuid, text,
  integer, jsonb, uuid, inet, text
) TO rcm_application;
-- migrate:down
