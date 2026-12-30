-- owner: rcm_owner_audit
-- migrate:up
-- The function of audit events as it was, but that a record of a type that is also of the firm
-- itself may be named without a practice (LD 220).

-- The one writer of audit events (record 005, FR-P3-004, FR-P3-005). Which firm, who acted and
-- in which session come from the signed scope, and with which roles from the grants, never from
-- the caller.
CREATE OR REPLACE FUNCTION platform.audit_append(
  action text, outcome text,
  practice uuid DEFAULT NULL, record_type text DEFAULT NULL, record uuid DEFAULT NULL,
  patient uuid DEFAULT NULL, page_number integer DEFAULT NULL, records jsonb DEFAULT NULL,
  version_before integer DEFAULT NULL, version_after integer DEFAULT NULL,
  content_hash bytea DEFAULT NULL, second_person uuid DEFAULT NULL,
  reason_code text DEFAULT NULL, record_count integer DEFAULT NULL, detail jsonb DEFAULT NULL,
  session uuid DEFAULT NULL, job uuid DEFAULT NULL, source_address inet DEFAULT NULL,
  country text DEFAULT NULL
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
  named record;
  part_practice uuid;
  parts integer := 0;
BEGIN
  IF append.firm IS NULL THEN
    RAISE EXCEPTION 'an audit event is written under a scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The job: in the scope of a job its own firm's and its own person's, who is not there and
  -- has no session. In any other scope there is none, and the session is that of the scope,
  -- or none where it has none. Under the platform nothing is written.
  IF (CASE platform.scope_kind()
        WHEN 'job' THEN audit_append.session IS NULL
          AND EXISTS (SELECT FROM identity.job AS j
                       WHERE j.firm_id = append.firm AND j.id = audit_append.job
                         AND j.started_by = platform.scope_account())
        WHEN 'platform' THEN false
        ELSE audit_append.job IS NULL
          AND audit_append.session IS NOT DISTINCT FROM platform.scope_session()
      END) IS NOT TRUE THEN
    RAISE EXCEPTION 'the job or the session is not one of the scope'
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
  -- A record of a practice names its practice, unless its type can be of the firm itself too.
  -- Of which of the two a given record is cannot be known here: the caller has read it from the
  -- row of the record, and never takes it from an input alone.
  IF (audit_append.record IS NULL) <> (audit_append.record_type IS NULL)
     OR (audit_append.patient IS NOT NULL
         AND (audit_append.record IS NULL OR audit_append.practice IS NULL))
     OR (audit_append.practice IS NULL
         AND EXISTS (SELECT FROM audit.record_type AS t
                      WHERE t.code = audit_append.record_type AND t.of_practice AND NOT t.of_firm_too)) THEN
    RAISE EXCEPTION 'a record has its type, a patient its record, and both their practice'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A practice is named under itself and a patient as the patient of the event, or the
  -- scope's hold on practices would be walked around by naming one as a record.
  IF (audit_append.record_type = 'practice' AND audit_append.record <> audit_append.practice)
     OR (audit_append.record_type = 'patient'
         AND audit_append.record IS DISTINCT FROM coalesce(audit_append.patient, audit_append.record)) THEN
    RAISE EXCEPTION 'a practice or a patient is named as itself' USING ERRCODE = 'check_violation';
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

  -- Every subject of the call gets its identifier here, each once and in one order. Two
  -- calls that name the same new subjects then wait for each other in a line, never in a
  -- ring, whatever the order of their lists.
  FOR named IN
    SELECT DISTINCT ON (s.kind, s.subject) s.kind, s.subject, s.practice
      FROM (VALUES ('practice', audit_append.practice, audit_append.practice),
                   ('account', platform.scope_account(), NULL),
                   ('account', audit_append.second_person, NULL),
                   (audit_append.record_type, audit_append.record, audit_append.practice),
                   ('patient', audit_append.patient, audit_append.practice)
            UNION ALL
            SELECT field.kind, field.subject,
                   coalesce((given.one ->> 'practice')::uuid, audit_append.practice)
              FROM jsonb_array_elements(coalesce(audit_append.records, '[]')) AS given (one),
                   LATERAL (VALUES (given.one ->> 'type', (given.one ->> 'id')::uuid),
                                   ('patient', (given.one ->> 'patient')::uuid))
                           AS field (kind, subject)) AS s (kind, subject, practice)
     WHERE s.subject IS NOT NULL
     ORDER BY s.kind, s.subject, s.practice
  LOOP
    PERFORM platform.audit_identifier(append.firm, named.practice, named.kind, named.subject);
  END LOOP;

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
    IF (part.kind = 'practice' AND part.subject IS DISTINCT FROM part_practice)
       OR (part.kind = 'patient' AND part.subject <> part.patient) THEN
      RAISE EXCEPTION 'a practice or a patient is named as itself'
        USING ERRCODE = 'check_violation';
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
          actor_roles, on_behalf, action, record_type, record_identifier, patient_identifier,
          page_number,
          outcome, session_id, job_id, source_address, country, reason_code, record_version_before,
          record_version_after, content_hash, second_person_identifier, record_count,
          part_count, detail)
  VALUES (append.event, append.firm, audit_append.practice,
          platform.audit_identifier(append.firm, audit_append.practice, 'practice',
                                    audit_append.practice),
          append.moment,
          platform.audit_identifier(append.firm, NULL, 'account', platform.scope_account()),
          -- Each once, by its code. Null where there is none: the column takes no empty list.
          (SELECT array_agg(DISTINCT g.role_code COLLATE "C" ORDER BY g.role_code COLLATE "C")
             FROM identity.role_grant AS g
            WHERE g.firm_id = append.firm AND g.account_id = (SELECT platform.scope_account())
              AND g.state = 'in_force'),
          CASE WHEN platform.scope_origin() = 'agent' THEN 'agent' ELSE 'none' END,
          audit_append.action, audit_append.record_type,
          platform.audit_identifier(append.firm, audit_append.practice,
                                    audit_append.record_type, audit_append.record),
          platform.audit_identifier(append.firm, audit_append.practice, 'patient',
                                    audit_append.patient),
          audit_append.page_number, audit_append.outcome, audit_append.session,
          audit_append.job, audit_append.source_address, audit_append.country,
          audit_append.reason_code,
          audit_append.version_before, audit_append.version_after, audit_append.content_hash,
          platform.audit_identifier(append.firm, NULL, 'account', audit_append.second_person),
          audit_append.record_count, append.parts, audit_append.detail);
  INSERT INTO audit.event_unsealed (event_id, firm_id, occurred_at)
  VALUES (append.event, append.firm, append.moment);
  RETURN append.event;
END
$$;
-- migrate:down
