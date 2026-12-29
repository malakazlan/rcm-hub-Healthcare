-- owner: rcm_owner_files
-- migrate:up
-- The gate asks whether the permission of the document's kind reaches its practice, or the firm
-- where it has none, and no longer only whether it is held (LD 213). All else is as it was. The
-- caller compares the firm.
CREATE OR REPLACE FUNCTION files.part_visible(
  state text, file_state_ok boolean, restricted_kind text, document_kind text, practice_id uuid
) RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED
  RETURN CASE WHEN files.part_in_scope(state, file_state_ok, document_kind, practice_id) THEN coalesce(platform.scope_reaches(
           CASE WHEN restricted_kind IS NOT NULL THEN files.restricted_permission(restricted_kind)
                -- A kind without its mark is restricted all the same.
                WHEN files.restricted_permission(document_kind) IS NOT NULL
                THEN files.restricted_permission(document_kind)
                WHEN document_kind = 'insurer_reference_document' THEN 'playbook.view'
                ELSE 'file.view' END, practice_id), false)
         ELSE false END;
-- migrate:down
