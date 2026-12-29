-- owner: rcm_owner_files
-- migrate:up
-- The one gate of the documents, and what stands behind it (FR-P4-130 to FR-P4-133, FR-P4-153,
-- SR-P4-029). The owner sees the rows of every firm: the conditions below are the wall. A
-- document that the gate hides and one that is not there have one answer.

-- The one permission that opens a document of a restricted kind; null for any other kind.
CREATE FUNCTION files.restricted_permission(kind text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN CASE WHEN kind = 'coverage_answer' THEN 'coverage.answer.open'
              WHEN kind IN ('insurer_contract', 'fee_schedule', 'schedule_confirmation') THEN 'feeschedule.view' END;

-- Whether a document of the scope's firm is one that work is done on, and of a practice that
-- the scope holds. A reference document is of the firm and of no practice, and it alone
-- (FR-P4-153): one that names a practice is hidden, and so is one of several practices
-- (FR-P4-158). The caller compares the firm.
CREATE FUNCTION files.part_in_scope(state text, file_state_ok boolean, document_kind text, practice_id uuid)
  RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED
  RETURN CASE WHEN (file_state_ok AND state IN ('waiting', 'reading', 'ready', 'needs_attention', 'failed')) IS NOT TRUE
              THEN false
              WHEN (practice_id IS NULL) IS DISTINCT FROM coalesce(document_kind = 'insurer_reference_document', false)
              THEN false
              WHEN practice_id IS NULL THEN coalesce(platform.scope_kind() IN ('staff', 'job'), false)
              ELSE coalesce(platform.scope_all() OR practice_id = ANY (platform.scope_practices()), false) END;

-- The gate: a restricted document opens with the permission of its kind and with nothing else,
-- a reference document with that of the playbook, and every other with that of files. The
-- caller compares the firm.
CREATE FUNCTION files.part_visible(
  state text, file_state_ok boolean, restricted_kind text, document_kind text, practice_id uuid
) RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED
  RETURN CASE WHEN files.part_in_scope(state, file_state_ok, document_kind, practice_id) THEN coalesce(platform.scope_has(
           CASE WHEN restricted_kind IS NOT NULL THEN files.restricted_permission(restricted_kind)
                -- A kind without its mark is restricted all the same.
                WHEN files.restricted_permission(document_kind) IS NOT NULL
                THEN files.restricted_permission(document_kind)
                WHEN document_kind = 'insurer_reference_document' THEN 'playbook.view'
                ELSE 'file.view' END), false)
         ELSE false END;

-- One document, for a member of the staff who may see it, with what is known of its kind.
CREATE FUNCTION files.part_open(part uuid) RETURNS TABLE (
  id uuid, practice_id uuid, received_file_id uuid, number integer, document_kind text,
  restricted_kind text, is_protected boolean, state text, reason text, page_count integer,
  file_name text, received_at timestamp with time zone, origin text, version integer,
  kind_state text, kind_confidence numeric
)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p.id, p.practice_id, p.received_file_id, p.number, p.document_kind, p.restricted_kind,
         p.is_protected, p.state, p.reason, p.page_count, p.file_name, p.received_at, p.origin,
         p.version, c.state, c.confidence
    FROM files.part AS p
    LEFT JOIN files.classification_and_link AS c
      ON c.firm_id = p.firm_id AND c.part_id = p.id AND c.subject = 'kind'
   WHERE p.firm_id = platform.scope_firm() AND platform.scope_is_of_staff() AND p.id = part_open.part
     AND files.part_visible(p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
$$;

-- The documents of a practice that a member of the staff may see, newest first, from the one
-- after `after`. Without a practice they are those of the firm. States and kinds that are null
-- ask for nothing.
CREATE FUNCTION files.parts_list(
  practice uuid, states text[], kinds text[], after uuid, "limit" integer
) RETURNS TABLE (
  id uuid, practice_id uuid, document_kind text, restricted_kind text, state text, reason text,
  page_count integer, received_at timestamp with time zone, origin text
)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF (parts_list."limit" BETWEEN 1 AND 200) IS NOT TRUE THEN
    RAISE EXCEPTION 'a list holds 1 to 200 documents' USING ERRCODE = 'check_violation';
  END IF;
  RETURN QUERY
  SELECT p.id, p.practice_id, p.document_kind, p.restricted_kind, p.state, p.reason, p.page_count,
         p.received_at, p.origin
    FROM files.part AS p
   WHERE p.firm_id = platform.scope_firm() AND platform.scope_is_of_staff()
     AND p.practice_id IS NOT DISTINCT FROM parts_list.practice
     AND (parts_list.states IS NULL OR p.state = ANY (parts_list.states))
     AND (parts_list.kinds IS NULL OR p.document_kind = ANY (parts_list.kinds))
     AND (parts_list.after IS NULL OR p.id < parts_list.after)
     AND files.part_visible(p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
   ORDER BY p.id DESC
   LIMIT parts_list."limit";
END
$$;

-- How many there are of them. The gate is asked once for all documents that are alike to it.
CREATE FUNCTION files.parts_count(practice uuid, states text[], kinds text[]) RETURNS bigint
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(sum(alike.many), 0)::bigint
    FROM (SELECT count(*) AS many
            FROM files.part AS p
           WHERE p.firm_id = platform.scope_firm() AND platform.scope_is_of_staff()
             AND p.practice_id IS NOT DISTINCT FROM parts_count.practice
             AND (parts_count.states IS NULL OR p.state = ANY (parts_count.states))
             AND (parts_count.kinds IS NULL OR p.document_kind = ANY (parts_count.kinds))
           GROUP BY p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id
          HAVING files.part_visible(p.state, p.file_state_ok, p.restricted_kind, p.document_kind, p.practice_id)
         ) AS alike
$$;

-- The document of the scope's firm, held until the transaction ends (record 055).
CREATE FUNCTION files.kind_held(part uuid) RETURNS files.part
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held files.part;
BEGIN
  SELECT p.* INTO held FROM files.part AS p
    WHERE p.firm_id = platform.scope_firm() AND p.id = kind_held.part
      FOR NO KEY UPDATE;
  RETURN held;
END
$$;

-- Gives a document its kind and its mark with it, and says whether the kind is restricted. The
-- way out of a restricted kind is closed to one person and to code (FR-P4-133).
CREATE FUNCTION files.kind_move(held files.part, kind text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  was constant text := files.restricted_permission(held.document_kind);
  opens constant text := files.restricted_permission(kind);
BEGIN
  IF was IS NOT NULL AND was IS DISTINCT FROM opens THEN
    RAISE EXCEPTION 'two_people_needed' USING ERRCODE = 'check_violation', CONSTRAINT = 'two_people_needed';
  END IF;
  -- A document of a practice is no reference document, and one of the firm is nothing else.
  IF (kind = 'insurer_reference_document') IS DISTINCT FROM (held.practice_id IS NULL) THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  UPDATE files.part AS p
     SET document_kind = kind_move.kind,
         restricted_kind = CASE WHEN opens IS NOT NULL THEN kind_move.kind END,
         version = p.version + 1
   WHERE p.firm_id = held.firm_id AND p.id = held.id;
  -- 39: delete search_entry rows of the part here
  RETURN opens IS NOT NULL;
END
$$;

-- What code proposes as the kind of a document, in a step of a job. What a person has decided
-- stays as it is.
CREATE FUNCTION files.kind_propose(part uuid, kind text, confidence numeric)
  RETURNS TABLE (outcome text, restricted boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held files.part;
BEGIN
  IF platform.scope_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'a kind is proposed under the scope of a step' USING ERRCODE = 'insufficient_privilege';
  END IF;
  held := files.kind_held(part);
  IF files.part_in_scope(held.state, held.file_state_ok, held.document_kind, held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  IF EXISTS (SELECT FROM files.classification_and_link AS c
              WHERE c.firm_id = held.firm_id AND c.part_id = held.id AND c.subject = 'kind'
                AND c.state <> 'proposed') THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  outcome := 'proposed';
  restricted := files.kind_move(held, kind);
  INSERT INTO files.classification_and_link AS c
         (firm_id, practice_id, part_id, subject, document_kind, confidence, state)
  VALUES (held.firm_id, held.practice_id, held.id, 'kind', kind_propose.kind, kind_propose.confidence, 'proposed')
  ON CONFLICT (firm_id, part_id, subject) WHERE subject IN ('kind', 'patient', 'insurer') DO UPDATE
     SET document_kind = excluded.document_kind, none_found = false, confidence = excluded.confidence,
         version = c.version + 1;
  RETURN NEXT;
END
$$;

-- What a person decides of the kind of a document that they may see: "confirmed" for the kind
-- that code proposed, "corrected" for another.
CREATE FUNCTION files.kind_decide(part uuid, kind text, decision text)
  RETURNS TABLE (outcome text, restricted boolean, was text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held files.part;
  fits boolean;
BEGIN
  IF (platform.scope_is_of_staff() AND platform.scope_has('file.classify.confirm')) IS NOT TRUE THEN
    RAISE EXCEPTION 'a kind is decided by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  held := files.kind_held(part);
  IF files.part_visible(held.state, held.file_state_ok, held.restricted_kind, held.document_kind,
                        held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  fits := CASE decision
            WHEN 'confirmed' THEN
              EXISTS (SELECT FROM files.classification_and_link AS c
                       WHERE c.firm_id = held.firm_id AND c.part_id = held.id AND c.subject = 'kind'
                         AND c.state = 'proposed' AND c.document_kind = kind_decide.kind)
            WHEN 'corrected' THEN kind_decide.kind IS DISTINCT FROM held.document_kind END;
  IF fits IS NOT TRUE THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'check_violation', CONSTRAINT = 'conflict';
  END IF;
  outcome := decision;
  was := held.document_kind;
  restricted := files.kind_move(held, kind);
  INSERT INTO files.classification_and_link AS c
         (firm_id, practice_id, part_id, subject, document_kind, decided_by, decided_at, state)
  VALUES (held.firm_id, held.practice_id, held.id, 'kind', kind_decide.kind, platform.scope_account(),
          clock_timestamp(), decision)
  ON CONFLICT (firm_id, part_id, subject) WHERE subject IN ('kind', 'patient', 'insurer') DO UPDATE
     SET document_kind = excluded.document_kind, none_found = false,
         -- How sure code was says nothing of the kind that a person put in its place.
         confidence = CASE excluded.state WHEN 'confirmed' THEN c.confidence END,
         decided_by = excluded.decided_by, decided_at = excluded.decided_at, state = excluded.state,
         version = c.version + 1;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION
  files.part_open(uuid),
  files.parts_list(uuid, text[], text[], uuid, integer),
  files.parts_count(uuid, text[], text[]),
  files.kind_decide(uuid, text, text)
  TO rcm_application;
-- The login of the steps that read documents.
GRANT EXECUTE ON FUNCTION files.kind_propose(uuid, text, numeric) TO rcm_job_normal;
-- migrate:down
