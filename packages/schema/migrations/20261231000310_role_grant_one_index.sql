-- owner: rcm_owner_tables
-- migrate:up
-- The index of the role that a user holds once begins with the same two columns: whoever read the
-- grants of a user by this one reads them by that, and a grant is written into one less.
DROP INDEX identity.role_grant_account;
-- migrate:down
