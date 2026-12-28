-- owner: rcm_owner_queue
-- migrate:up
-- The signed head of a scope holds a purpose of at most 63 characters (record 002), and the
-- next files narrow the three columns that a purpose comes from to that. The owner of the
-- queue looks: to the owner of the tables, row security shows no job and no step, and it
-- would not say so.
DO $$
BEGIN
  IF EXISTS (SELECT FROM identity.job WHERE length(purpose) > 63)
     OR EXISTS (SELECT FROM queue.step WHERE length(purpose) > 63)
     OR EXISTS (SELECT FROM platform.operation WHERE length(name) > 63) THEN
    RAISE EXCEPTION 'a job, a step or an operation holds a name longer than 63 characters, which no scope can carry'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$$;
-- migrate:down
