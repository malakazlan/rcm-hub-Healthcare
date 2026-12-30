-- owner: rcm_owner_tables
-- migrate:up
-- One mask in force for each area of a page, as the index said that goes; the whole page is an
-- area too. A constraint can be asked at the end of a transaction: masks that a turn moves can
-- exchange their places, and each new one is there before the old one goes.
DROP INDEX files.page_mask_in_force_once;
ALTER TABLE files.page_mask ADD CONSTRAINT page_mask_in_force_once
  EXCLUDE USING btree (firm_id WITH =, page_id WITH =, (coalesce(area, '"whole"'::jsonb)) WITH =)
  WHERE (state = 'in_force') DEFERRABLE INITIALLY IMMEDIATE;
-- migrate:down
