-- owner: rcm_owner_scope
-- migrate:up
-- How many a firm invited today, by the firm's own day; and the session of whoever invites, for
-- the event of an invitation that expired.
GRANT EXECUTE ON FUNCTION platform.firm_today(), platform.firm_midnight(date), platform.scope_session() TO rcm_owner_access;
-- migrate:down
