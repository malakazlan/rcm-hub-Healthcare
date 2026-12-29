-- owner: rcm_owner_files
-- migrate:up
-- Who decides the kind of a document may do so for its practice, or for the firm where it has
-- none (LD 213): it was asked only whether the permission is held. All else is as it was, but
-- that a document its caller may not see is not found also for one who may decide of none.
CREATE OR REPLACE FUNCTION files.kind_decide(part uuid, kind text, decision text)
  RETURNS TABLE (outcome text, restricted boolean, was text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held files.part;
  fits boolean;
BEGIN
  IF platform.scope_is_of_staff() IS NOT TRUE THEN
    RAISE EXCEPTION 'a kind is decided by a person who may' USING ERRCODE = 'insufficient_privilege';
  END IF;
  held := files.kind_held(part);
  IF files.part_visible(held.state, held.file_state_ok, held.restricted_kind, held.document_kind,
                        held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'check_violation', CONSTRAINT = 'not_found';
  END IF;
  -- For the practice of the document, which is known only here; of one that is hidden nothing
  -- is said before.
  IF platform.scope_reaches('file.classify.confirm', held.practice_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'a kind is decided by a person who may' USING ERRCODE = 'insufficient_privilege';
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
-- migrate:down
