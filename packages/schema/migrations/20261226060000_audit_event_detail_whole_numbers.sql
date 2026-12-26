-- owner: rcm_owner_tables
-- migrate:up
-- A number among the further values, alone or in a list, is whole and at most 2^53 - 1 in
-- size: the hash of an event has to come out the same in every language.
ALTER TABLE audit.event
  ADD CONSTRAINT event_detail_whole_numbers CHECK (
    NOT pg_catalog.jsonb_path_exists(
      detail,
      '$.*[*] ? (@ > 9007199254740991 || @ < -9007199254740991 || @.floor() != @)')
  ) NOT VALID;
-- migrate:down
