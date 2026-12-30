-- owner: rcm_owner_tables
-- migrate:up
-- What the bytes of a document are, by its own content: an entry of an archive has another
-- kind than its file, and whoever draws its pages has to know which.
ALTER TABLE files.part ADD COLUMN file_kind text;
-- migrate:down
