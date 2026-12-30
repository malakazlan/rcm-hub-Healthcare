-- owner: rcm_owner_tables
-- migrate:up
-- Who gave a user a practice, or every practice (FR-P2-085). Empty in the rows of before, and in
-- those that no function writes yet: nothing on a server has written one.
ALTER TABLE identity.practice_assignment ADD COLUMN given_by uuid;
-- migrate:down
