-- owner: rcm_owner_scope
-- migrate:up
-- What the opener of a step would answer for it at this moment, without opening it: whoever
-- stops a job asks this and does not believe the worker (record 014 point 6). The reads and
-- their order are those of platform.scope_begin_step, which stand here once more, and a
-- test holds the two to one answer: "gone", "ended", "firm_closed", "person_stopped",
-- "rights_gone" or "opened". It takes the hash that the owner of the queue has made of the
-- token, and answers that owner alone. It is stable, so the server lets it neither write nor
-- lock, and it reads what the statement that calls it reads: to ask again is to call it in a
-- statement of its own.
CREATE FUNCTION platform.step_cause(step uuid, hash bytea) RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  cause text;
BEGIN
  SELECT CASE
           WHEN (j.state IN ('queued', 'running')) IS NOT TRUE THEN 'ended'
           WHEN f.state = 'closed' THEN 'firm_closed'
           WHEN (a.kind = 'firm_user' AND a.state = 'active') IS NOT TRUE THEN 'person_stopped'
           WHEN (j.practices_resolved AND CASE WHEN j.all_practices THEN assigned.everywhere
                                               ELSE named.kept = j.practice_count AND named.lost = 0 END) IS NOT TRUE
             THEN 'rights_gone'
           ELSE 'opened'
         END
    INTO cause
    FROM queue.step AS s
    JOIN identity.job AS j ON j.firm_id = s.firm_id AND j.id = s.job_id
    JOIN identity.firm AS f ON f.id = j.firm_id
    JOIN identity.account AS a ON a.firm_id = j.firm_id AND a.id = j.started_by
   CROSS JOIN LATERAL (
     SELECT EXISTS (SELECT FROM identity.practice_assignment AS p
                     WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                       AND p.state = 'in_force' AND p.all_practices) AS everywhere
   ) AS assigned
   CROSS JOIN LATERAL (
     -- An assignment stays when its practice is archived, so the practice is asked too.
     SELECT count(*) AS kept,
            count(*) FILTER (WHERE NOT (
              EXISTS (SELECT FROM identity.practice AS c
                       WHERE c.firm_id = n.firm_id AND c.id = n.practice_id
                         AND c.state IN ('setup', 'active'))
              AND (assigned.everywhere
                   OR EXISTS (SELECT FROM identity.practice_assignment AS p
                               WHERE p.firm_id = a.firm_id AND p.account_id = a.id
                                 AND p.state = 'in_force' AND p.practice_id = n.practice_id))
            )) AS lost
       FROM identity.job_practice AS n
      WHERE n.firm_id = j.firm_id AND n.job_id = j.id
   ) AS named
   WHERE s.id = step_cause.step AND s.lease_hash = step_cause.hash AND s.state = 'ready';
  -- A step without its job, or a job without its person, is one the references refuse.
  RETURN coalesce(cause, 'gone');
END
$$;
GRANT EXECUTE ON FUNCTION platform.step_cause(uuid, bytea) TO rcm_owner_queue;
-- migrate:down
