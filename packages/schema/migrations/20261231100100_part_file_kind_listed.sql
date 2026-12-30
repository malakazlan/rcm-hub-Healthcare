-- owner: rcm_owner_tables
-- migrate:up
ALTER TABLE files.part
  ADD CONSTRAINT part_file_kind CHECK (
    file_kind IN ('pdf', 'png', 'jpeg', 'tiff', 'csv', 'xlsx', 'zip', 'x12')) NOT VALID;
-- migrate:down
