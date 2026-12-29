-- owner: rcm_owner_tables
-- migrate:up
-- The sessions that have ended already get a word of their own for it, which nothing writes
-- again. A default would give the word to those that are active too, and row security shows
-- the owner no row to change: so the column is written anew, by the state beside it.
ALTER TABLE identity.session
  ALTER COLUMN end_cause TYPE text USING (CASE WHEN state = 'ended' THEN 'before_causes' END);
-- migrate:down
