-- owner: rcm_owner_queue
-- migrate:up
-- The taker hands steps out and ends what died (record 014 points 3 and 7).
GRANT EXECUTE ON FUNCTION
  queue.take(text, text, text[], integer, integer), queue.sweep(integer),
  queue.job_settle(integer), queue.platform_job_settle(integer)
  TO rcm_queue;
-- A job keeps the step it was handed, ends it, queues the next one, and stops its job when the
-- step opens no more. It never takes: a take gives the tokens of every firm's steps.
GRANT EXECUTE ON FUNCTION
  queue.extend(uuid[], bytea[]), queue.step_finish(uuid, bytea),
  queue.step_retry(uuid, bytea, integer, boolean), queue.step_fail(uuid, bytea),
  queue.job_stop(uuid, bytea),
  queue.enqueue(uuid, text, text, uuid, timestamp with time zone, smallint)
  TO rcm_job_interactive, rcm_job_normal, rcm_job_bulk;
-- migrate:down
