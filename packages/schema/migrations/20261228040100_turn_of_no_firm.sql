-- owner: rcm_owner_tables
-- migrate:up
-- The steps of the platform that are of no firm take their turn as one more party: a row
-- without a firm, and one of them for each class. A primary key takes no empty firm, so the
-- row has a key of its own.
ALTER TABLE queue.turn
  DROP CONSTRAINT turn_pkey,
  ALTER COLUMN firm_id DROP NOT NULL,
  ADD COLUMN id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  ADD CONSTRAINT turn_party UNIQUE NULLS NOT DISTINCT (class, firm_id);
-- migrate:down
