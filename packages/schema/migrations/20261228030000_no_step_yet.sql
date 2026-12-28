-- owner: rcm_owner_queue
-- migrate:up
-- The next file adds stored columns to the two tables of steps, which rewrites every row.
-- No function writes a step yet, so there is none, and the file is for that case alone. The
-- owner of the queue looks: to the owner of the tables, row security shows no row, and it
-- would not say so.
DO $$
BEGIN
  IF EXISTS (SELECT FROM queue.step) OR EXISTS (SELECT FROM queue.platform_step) THEN
    RAISE EXCEPTION 'a step waits or has failed: this change is for tables without a row'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$$;
-- migrate:down
