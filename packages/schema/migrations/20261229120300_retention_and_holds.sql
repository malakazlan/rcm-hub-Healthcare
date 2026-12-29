-- owner: rcm_owner_files
-- migrate:up
-- How long documents are kept, what is held back from erasure and what is due for it (FR-P4-024,
-- FR-P4-104, FR-P4-105, FR-P4-107). The owner sees the rows of every firm: the conditions below
-- are the wall. A permission is asked for as far as it reaches: a period, the count of what is due and
-- a hold on the firm are of the whole firm. Nothing here erases, shortens or clears.

-- The years for which a firm keeps a kind of document: those in force, or the seven that the
-- product ships.
CREATE FUNCTION files.retention_years(firm uuid, kind text) RETURNS integer
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (platform.scope_kind() IN ('staff', 'job') AND retention_years.firm = platform.scope_firm()) IS NOT TRUE THEN
    RAISE EXCEPTION 'a period is that of the firm of the scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN coalesce((SELECT r.years FROM files.retention_rule AS r
                    WHERE r.firm_id = retention_years.firm AND r.document_kind = retention_years.kind
                      AND r.state = 'in_force'), 7);
END
$$;

-- Makes the period of a kind longer, at once and for the documents that are there too. Of two
-- at the same moment one meets the index of the versions in force.
CREATE FUNCTION files.retention_lengthen(kind text, years integer)
  RETURNS TABLE (version_number integer, was integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  firm constant uuid := platform.scope_firm();
  request uuid;
BEGIN
  IF (platform.scope_is_of_staff() AND platform.scope_reaches('file.retention.manage', NULL)) IS NOT TRUE THEN
    RAISE EXCEPTION 'a period is made longer by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- What is replaced is read as it is replaced: another person can have changed it just now. Its
  -- confirmation stays valid for the longer period (FR-P4-107).
  UPDATE files.retention_rule AS r SET state = 'replaced'
   WHERE r.firm_id = firm AND r.document_kind = retention_lengthen.kind AND r.state = 'in_force'
  RETURNING r.years, r.change_request_id INTO retention_lengthen.was, request;
  retention_lengthen.was := coalesce(retention_lengthen.was, files.retention_years(firm, kind));
  IF (retention_lengthen.years > retention_lengthen.was) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_longer' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_longer';
  END IF;
  INSERT INTO files.retention_rule AS r
         (firm_id, document_kind, years, version_number, previous_years, changed_by, change_request_id,
          in_force_from, state)
  SELECT firm, retention_lengthen.kind, retention_lengthen.years, coalesce(max(v.version_number), 0) + 1,
         retention_lengthen.was, platform.scope_account(), request, clock_timestamp(), 'in_force'
    FROM files.retention_rule AS v
   WHERE v.firm_id = firm AND v.document_kind = retention_lengthen.kind
  RETURNING r.version_number INTO retention_lengthen.version_number;
  RETURN NEXT;
END
$$;

-- The versions of the firm's periods, of one kind or of all.
CREATE FUNCTION files.retention_versions(kind text) RETURNS TABLE (
  document_kind text, version_number integer, years integer, previous_years integer, changed_by uuid,
  change_request_id uuid, in_force_from timestamp with time zone, state text
)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT r.document_kind, r.version_number, r.years, r.previous_years, r.changed_by, r.change_request_id,
         r.in_force_from, r.state
    FROM files.retention_rule AS r
   WHERE r.firm_id = platform.scope_firm() AND platform.scope_is_of_staff()
     AND platform.scope_reaches('file.retention.manage', NULL)
     AND (retention_versions.kind IS NULL OR r.document_kind = retention_versions.kind)
   ORDER BY r.document_kind, r.version_number
$$;

-- Lets nobody set a hold on a practice, or on the firm where none is named, while an act runs
-- that the hold would change, and the other way round (FR-P4-105): the setting of a hold, a split
-- and the first step of an erasure each take it before they read what they change. The keys are
-- two int4 cut from the last eight bytes of the uuid of the practice, or of the firm: for a firm
-- they are those of the begin of an upload, which it so waits for.
CREATE FUNCTION files.hold_lock(practice uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  place constant bytea := uuid_send(coalesce(practice, platform.scope_firm()));
BEGIN
  PERFORM pg_advisory_xact_lock(substr(place, 9, 4)::integer, substr(place, 13, 4)::integer);
END
$$;

-- Sets a hold on the firm, a practice or one document. `practice` is that of the document, null
-- for one of the firm. A place that the permission does not reach is not there, and neither is a
-- document that the caller may not see; a practice of another firm is refused by its key.
CREATE FUNCTION files.hold_set(scope_kind text, practice uuid, part uuid, reason text) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  made uuid;
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'a hold is set by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF platform.scope_reaches('file.hold.manage', practice) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  PERFORM files.hold_lock(practice);
  -- After the lock, in a statement of its own, which sees what was committed meanwhile.
  IF hold_set.scope_kind = 'document'
     AND NOT EXISTS (SELECT FROM files.part_open(hold_set.part) AS p
                      WHERE p.practice_id IS NOT DISTINCT FROM hold_set.practice) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  INSERT INTO files.legal_hold (firm_id, scope_kind, practice_id, part_id, reason, set_by, state)
  VALUES (platform.scope_firm(), hold_set.scope_kind,
          CASE WHEN hold_set.scope_kind IS DISTINCT FROM 'document' THEN practice END,
          part, hold_set.reason, platform.scope_account(), 'active')
  RETURNING id INTO made;
  RETURN made;
END
$$;

-- The active holds that the caller may set and clear, newest first, from the one after `after`:
-- those whose place the permission reaches. One on a document is found whatever became of the
-- document, and by who may not open it: of the document it tells the identifier alone. With a
-- practice they are the ones that cover something of it, those on the firm among them.
CREATE FUNCTION files.holds_of(practice uuid, after uuid, "limit" integer) RETURNS TABLE (
  id uuid, scope_kind text, practice_id uuid, part_id uuid, copied_from_id uuid, reason text,
  set_by uuid, set_at timestamp with time zone
)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF (holds_of."limit" BETWEEN 1 AND 200) IS NOT TRUE THEN
    RAISE EXCEPTION 'a list holds 1 to 200 holds' USING ERRCODE = 'check_violation';
  END IF;
  RETURN QUERY
  SELECT h.id, h.scope_kind, coalesce(h.practice_id, p.practice_id), h.part_id, h.copied_from_id, h.reason,
         h.set_by, h.set_at
    FROM files.legal_hold AS h
    LEFT JOIN files.part AS p ON p.firm_id = h.firm_id AND p.id = h.part_id
   WHERE h.firm_id = platform.scope_firm() AND platform.scope_is_of_staff()
     AND h.state = 'active' AND (h.part_id IS NULL OR p.id IS NOT NULL)
     AND platform.scope_reaches('file.hold.manage', CASE h.scope_kind
           WHEN 'firm' THEN holds_of.practice ELSE coalesce(h.practice_id, p.practice_id) END)
     AND (holds_of.practice IS NULL OR h.scope_kind = 'firm'
          OR coalesce(h.practice_id, p.practice_id) = holds_of.practice)
     AND (holds_of.after IS NULL OR h.id < holds_of.after)
   ORDER BY h.id DESC
   LIMIT holds_of."limit";
END
$$;

-- Puts every active hold on a document on each document that was made of it, in the transaction
-- that makes them (FR-P4-105). A copy names the first hold, with which it is cleared. The order of
-- the locks is the practice and then the document: the caller runs files.hold_lock for the practice
-- before it locks the row of `from_part`. Here the same transaction takes it once more, which waits
-- for nobody.
CREATE FUNCTION files.holds_copy(from_part uuid, to_parts uuid[]) RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  source files.part;
BEGIN
  SELECT p.* INTO source FROM files.part AS p WHERE p.firm_id = firm AND p.id = from_part;
  IF source.id IS NULL
     OR EXISTS (SELECT FROM unnest(to_parts) AS t (id)
                 WHERE NOT EXISTS (SELECT FROM files.part AS p WHERE p.firm_id = firm AND p.id = t.id)) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  PERFORM files.hold_lock(source.practice_id);
  INSERT INTO files.legal_hold (firm_id, scope_kind, part_id, copied_from_id, reason, set_by, set_at, state)
  SELECT h.firm_id, 'document', t.id, coalesce(h.copied_from_id, h.id), h.reason, h.set_by, h.set_at, 'active'
    FROM files.legal_hold AS h CROSS JOIN unnest(to_parts) AS t (id)
   WHERE h.firm_id = firm AND h.part_id = from_part AND h.state = 'active';
END
$$;

-- What of the firm is due for erasure, by kind and count and nothing else: the documents whose
-- period has ended, apart from those that a hold keeps back. One whose kind is not known has the
-- period of "other" (FR-P4-157). `confirmed` says whether two people agreed to the period,
-- without which nothing is erased by itself (FR-P4-107).
CREATE FUNCTION files.erasure_due() RETURNS TABLE (
  document_kind text, due_count bigint, held_count bigint, oldest_due date, confirmed boolean
)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  WITH period AS MATERIALIZED (
    SELECT k.kind, files.retention_years(platform.scope_firm(), k.kind) AS years, r.change_request_id IS NOT NULL AS confirmed,
           (statement_timestamp() AT TIME ZONE 'UTC')::date AS today
      FROM unnest('{payment_file,claim_file,spreadsheet,clinical_note,denial_letter,insurer_decision,authorization_letter,signed_statement,patient_consent,insurer_reference_document,practice_agreement,records_request,refund_demand,platform_document,coverage_answer,insurer_contract,fee_schedule,schedule_confirmation,payment_statement,patient_payment,other}'::text[])
           WITH ORDINALITY AS k (kind, place)
      LEFT JOIN files.retention_rule AS r
        ON r.firm_id = platform.scope_firm() AND r.document_kind = k.kind AND r.state = 'in_force'
     WHERE platform.scope_is_of_staff()
       AND (platform.scope_reaches('file.retention.manage', NULL) OR platform.scope_reaches('file.hold.manage', NULL))
     ORDER BY k.place
  ), ended AS (
    SELECT d.kind, d.ends,
           EXISTS (SELECT FROM files.legal_hold AS h
                    WHERE h.firm_id = p.firm_id AND h.state = 'active'
                      AND (h.scope_kind = 'firm' OR h.practice_id = p.practice_id OR h.part_id = p.id)) AS held
      FROM files.part AS p
      JOIN period AS e ON e.kind = coalesce(p.document_kind, 'other')
     CROSS JOIN LATERAL (SELECT e.kind, (p.retention_start + make_interval(years => e.years))::date AS ends) AS d
     WHERE p.firm_id = platform.scope_firm()
       AND p.state IN ('ready', 'needs_attention', 'failed', 'quarantined')
       -- So many years have so many days at least, which the index can look for.
       AND p.retention_start <= e.today - 365 * (SELECT min(shortest.years) FROM period AS shortest)
       AND d.ends <= e.today
  )
  SELECT e.kind, count(d.kind) FILTER (WHERE NOT d.held), count(d.kind) FILTER (WHERE d.held),
         min(d.ends) FILTER (WHERE NOT d.held), e.confirmed
    FROM period AS e LEFT JOIN ended AS d ON d.kind = e.kind
   GROUP BY e.kind, e.confirmed
   ORDER BY e.kind
$$;

GRANT EXECUTE ON FUNCTION
  files.retention_years(uuid, text),
  files.retention_lengthen(text, integer),
  files.retention_versions(text),
  files.hold_set(text, uuid, uuid, text),
  files.holds_of(uuid, uuid, integer),
  files.erasure_due()
  TO rcm_application;
-- migrate:down
