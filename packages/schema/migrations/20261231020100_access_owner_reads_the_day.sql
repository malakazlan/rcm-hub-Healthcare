-- owner: rcm_owner_scope
-- migrate:up
-- How many a firm invited today, by the firm's own day.
GRANT EXECUTE ON FUNCTION platform.firm_today(), platform.firm_midnight(date) TO rcm_owner_access;
-- migrate:down
