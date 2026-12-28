-- owner: rcm_owner_queue
-- migrate:up
-- The next file changes the key of the turns, which is built again over every row. No
-- function writes a turn yet, so there is none, and the file is for that case alone. The
-- owner of the queue looks: to the owner of the tables, row security shows no row, and it
-- would not say so.
DO $$
BEGIN
  IF EXISTS (SELECT FROM queue.turn) THEN
    RAISE EXCEPTION 'a class has served somebody: this change is for a table without a row'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$$;
-- migrate:down
