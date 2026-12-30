-- owner: rcm_owner_scope
-- migrate:up
-- A notice of a practice is shown while its reader holds the practice (SR-P5-08): the functions
-- that show it ask the scope which those are.
GRANT EXECUTE ON FUNCTION platform.scope_all(), platform.scope_practices() TO rcm_owner_notice;
-- migrate:down
