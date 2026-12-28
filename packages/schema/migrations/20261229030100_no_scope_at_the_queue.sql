-- owner: rcm_owner_queue
-- migrate:up
-- The four functions of the queue that work across firms refuse a transaction with a scope
-- open. Each is for the process that hands steps out, which has none. The work of a step has
-- one, and through the take it would be handed the tokens of other firms' steps, and each token
-- opens the scope of its firm.
--
-- The kind of the scope is not enough to ask: the head of a scope is a setting, and whoever
-- has the scope can empty it. That the transaction has its identifier nobody can undo, and
-- the opener gives it one (record 002 point 4). So each of the four also refuses a transaction
-- that has written or has held a row, and one of them a transaction is the rule.
--
-- Both are asked after the arguments and before anything is locked or read. The rest of each
-- body is as it was, and so are the arguments, the owner and the rights: nobody may call them
-- yet. `queue.extend` is not among them. It answers for the steps whose tokens the caller
-- holds, a step's own worker among them, and says "gone" of every other.

-- Hands out steps, as it did (20261228041100).
-- One a transaction, and before anything else that writes: no scope may be open, and the head
-- of one is a setting that its holder can empty, but the identifier of the transaction is not.
CREATE OR REPLACE FUNCTION queue.take(of_class text, of_runtime text, kinds text[], n integer, firm_cap integer)
  RETURNS TABLE (id uuid, side text, job uuid, class text, kind text, token bytea)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan
  SET enable_seqscan = off
  SET enable_sort = off
AS $$
DECLARE
  -- No firm has this identifier.
  nobody constant uuid := '00000000-0000-0000-0000-000000000000';
  class_key constant integer := array_position('{interactive,normal,bulk,import,reading}'::text[], of_class);
  -- How many steps one call ends: they are of nobody's n, and a take stays short.
  most_ended constant integer := 100;
  still integer := n;
  -- The parties that may get a step, in their turn, and how many more each may run.
  parties uuid[];
  rooms integer[];
  next_parties uuid[];
  next_rooms integer[];
  share integer;
  wanted integer;
  chosen integer;
  handed integer;
  ended integer;
  ended_in_all integer := 0;
  found_step record;
BEGIN
  IF class_key IS NULL
     OR (of_runtime IN ('none', 'node', 'python')) IS NOT TRUE
     OR (cardinality(kinds) BETWEEN 1 AND 200) IS NOT TRUE
     OR EXISTS (SELECT FROM unnest(kinds) AS asked (code)
                 WHERE (asked.code ~ '^[a-z][a-z0-9_.]{0,62}$') IS NOT TRUE)
     OR (n BETWEEN 1 AND 100) IS NOT TRUE
     OR (firm_cap BETWEEN 1 AND 1000) IS NOT TRUE THEN
    RAISE EXCEPTION 'a take names a class, a child program, 1 to 200 kinds, 1 to 100 steps and a cap of 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'a take runs where no scope is open' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a take is the first of its transaction that writes' USING ERRCODE = 'active_sql_transaction';
  END IF;

  -- One take of a class after the other, to the end of the transaction: two at once would
  -- each count what a firm runs without the steps of the other. 14 is for the take alone.
  PERFORM pg_advisory_xact_lock(14, class_key);

  -- A step runs while its lease does. One whose lease has run out runs as well when its row
  -- cannot be locked: its own transaction is alive and holds it.
  -- Asked first: which kinds each party waits with, and of those the caller can run,
  -- whether one step could be taken now. A party without one is not asked again.
  -- A kind is asked for as a range of one and is in the order, here and below: so only the
  -- index that holds the kinds gives the order, and never one that reads every other kind.
  WITH RECURSIVE
  firms (party, code) AS (
    (SELECT s.firm_id, s.step_kind FROM queue.step AS s
      WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
      ORDER BY s.firm_id, s.step_kind LIMIT 1)
    UNION ALL
    SELECT following.*
      FROM firms AS f
     CROSS JOIN LATERAL (
            SELECT s.firm_id, s.step_kind FROM queue.step AS s
             WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
               AND (s.firm_id, s.step_kind) > (f.party, f.code)
             ORDER BY s.firm_id, s.step_kind LIMIT 1) AS following
  ),
  runs (party, code) AS (
    (SELECT s.concerns, s.step_kind FROM queue.platform_step AS s
      WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
      ORDER BY s.concerns, s.step_kind LIMIT 1)
    UNION ALL
    SELECT following.*
      FROM runs AS r
     CROSS JOIN LATERAL (
            SELECT s.concerns, s.step_kind FROM queue.platform_step AS s
             WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
               AND (s.concerns, s.step_kind) > (r.party, r.code)
             ORDER BY s.concerns, s.step_kind LIMIT 1) AS following
  ),
  waiting (party) AS (
    SELECT f.party FROM firms AS f
     WHERE f.code = ANY (kinds)
       AND (SELECT true FROM queue.step AS s
             WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
               AND s.firm_id = f.party AND s.step_kind BETWEEN f.code AND f.code
               AND s.due_at <= now() AND (s.lease_until IS NULL OR s.lease_until <= now())
             ORDER BY s.step_kind, s.priority, s.due_at LIMIT 1)
    UNION
    SELECT r.party FROM runs AS r
     WHERE r.code = ANY (kinds)
       AND (SELECT true FROM queue.platform_step AS s
             WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
               AND s.concerns = r.party AND s.step_kind BETWEEN r.code AND r.code
               AND s.due_at <= now() AND (s.lease_until IS NULL OR s.lease_until <= now())
             ORDER BY s.step_kind, s.priority, s.due_at LIMIT 1)
  ),
  free_steps AS (
    SELECT s.id FROM queue.step AS s
     WHERE s.class = of_class AND s.lease_until <= now()
       FOR NO KEY UPDATE SKIP LOCKED
  ),
  free_platform_steps AS (
    SELECT s.id FROM queue.platform_step AS s
     WHERE s.class = of_class AND s.lease_until <= now()
       FOR NO KEY UPDATE SKIP LOCKED
  ),
  running AS (
    SELECT held.party, count(*)::integer AS steps
      FROM (SELECT s.firm_id AS party FROM queue.step AS s
             WHERE s.class = of_class AND s.lease_until IS NOT NULL
               AND s.id NOT IN (SELECT f.id FROM free_steps AS f)
            UNION ALL
            SELECT s.concerns FROM queue.platform_step AS s
             WHERE s.class = of_class AND s.lease_until IS NOT NULL
               AND s.id NOT IN (SELECT f.id FROM free_platform_steps AS f)) AS held
     GROUP BY held.party
  )
  SELECT array_agg(w.party ORDER BY t.served_at NULLS FIRST, w.party),
         array_agg(firm_cap - coalesce(r.steps, 0) ORDER BY t.served_at NULLS FIRST, w.party)
    INTO parties, rooms
    FROM waiting AS w
    LEFT JOIN running AS r ON r.party = w.party
    LEFT JOIN queue.turn AS t ON t.class = of_class AND coalesce(t.firm_id, nobody) = w.party
   WHERE coalesce(r.steps, 0) < firm_cap;

  -- One step a party in turn. Where everybody can have several, they are read at once: as
  -- many rounds as fit into what is left, and then the rest from the first party on.
  WHILE still > 0 AND cardinality(parties) > 0 LOOP
    share := greatest(still / cardinality(parties), 1);
    next_parties := '{}';
    next_rooms := '{}';
    FOR at IN 1 .. cardinality(parties) LOOP
      EXIT WHEN still = 0;
      wanted := least(share, rooms[at]);
      chosen := 0;
      handed := 0;
      ended := 0;
      -- The kinds that wait for this party are looked up first, and of each the next steps.
      FOR found_step IN
        SELECT ready.*
          FROM (
            SELECT 'firm' AS side, s.*
              FROM (WITH RECURSIVE waiting (code) AS (
                      (SELECT s.step_kind FROM queue.step AS s
                        WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                          AND s.firm_id = parties[at]
                        ORDER BY s.step_kind LIMIT 1)
                      UNION ALL
                      SELECT (SELECT s.step_kind FROM queue.step AS s
                               WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                                 AND s.firm_id = parties[at] AND s.step_kind > w.code
                               ORDER BY s.step_kind LIMIT 1)
                        FROM waiting AS w WHERE w.code IS NOT NULL)
                    SELECT w.code FROM waiting AS w WHERE w.code = ANY (kinds)) AS k
             CROSS JOIN LATERAL (
                    SELECT s.id, s.job_id AS job, s.step_kind, s.crashes, s.max_crashes, s.priority, s.due_at
                      FROM queue.step AS s
                     WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                       AND s.firm_id = parties[at] AND s.step_kind BETWEEN k.code AND k.code
                       AND s.due_at <= now() AND (s.lease_until IS NULL OR s.lease_until <= now())
                       AND (s.crashes < s.max_crashes OR ended_in_all < most_ended)
                     ORDER BY s.step_kind, s.priority, s.due_at LIMIT wanted
                       FOR NO KEY UPDATE SKIP LOCKED) AS s
            UNION ALL
            SELECT 'platform', s.*
              FROM (WITH RECURSIVE waiting (code) AS (
                      (SELECT s.step_kind FROM queue.platform_step AS s
                        WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                          AND s.concerns = parties[at]
                        ORDER BY s.step_kind LIMIT 1)
                      UNION ALL
                      SELECT (SELECT s.step_kind FROM queue.platform_step AS s
                               WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                                 AND s.concerns = parties[at] AND s.step_kind > w.code
                               ORDER BY s.step_kind LIMIT 1)
                        FROM waiting AS w WHERE w.code IS NOT NULL)
                    SELECT w.code FROM waiting AS w WHERE w.code = ANY (kinds)) AS k
             CROSS JOIN LATERAL (
                    SELECT s.id, s.platform_job_id, s.step_kind, s.crashes, s.max_crashes, s.priority, s.due_at
                      FROM queue.platform_step AS s
                     WHERE s.state = 'ready' AND s.class = of_class AND s.runtime = of_runtime
                       AND s.concerns = parties[at] AND s.step_kind BETWEEN k.code AND k.code
                       AND s.due_at <= now() AND (s.lease_until IS NULL OR s.lease_until <= now())
                       AND (s.crashes < s.max_crashes OR ended_in_all < most_ended)
                     ORDER BY s.step_kind, s.priority, s.due_at LIMIT wanted
                       FOR NO KEY UPDATE SKIP LOCKED) AS s
          ) AS ready
         ORDER BY ready.priority, ready.due_at LIMIT wanted
      LOOP
        chosen := chosen + 1;
        IF found_step.crashes = found_step.max_crashes THEN
          CONTINUE WHEN ended_in_all = most_ended;
          ended := ended + 1;
          ended_in_all := ended_in_all + 1;
          PERFORM queue.steps_used_up(
            CASE WHEN found_step.side = 'firm' THEN ARRAY[found_step.id] END,
            CASE WHEN found_step.side = 'platform' THEN ARRAY[found_step.id] END);
          CONTINUE;
        END IF;
        handed := handed + 1;
        id := found_step.id;
        side := found_step.side;
        job := found_step.job;
        class := of_class;
        kind := found_step.step_kind;
        -- Random bytes of the server's strong source, more than 32 of them: a uuid of this
        -- kind has 122 random bits, and the hash of three has 32 bytes without a pattern.
        token := sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()));
        IF side = 'firm' THEN
          UPDATE queue.step AS s
             SET crashes = s.crashes + 1, lease_until = clock_timestamp() + queue.lease_time(), lease_hash = sha256(token)
           WHERE s.id = found_step.id;
        ELSE
          UPDATE queue.platform_step AS s
             SET crashes = s.crashes + 1, lease_until = clock_timestamp() + queue.lease_time(), lease_hash = sha256(token)
           WHERE s.id = found_step.id;
        END IF;
        RETURN NEXT;
      END LOOP;
      still := still - handed;
      IF handed + ended > 0 THEN
        INSERT INTO queue.turn AS t (class, firm_id, served_at)
        VALUES (of_class, nullif(parties[at], nobody), clock_timestamp())
        ON CONFLICT ON CONSTRAINT turn_party DO UPDATE SET served_at = excluded.served_at;
      END IF;
      IF chosen = wanted AND handed < rooms[at] THEN
        next_parties := next_parties || parties[at];
        next_rooms := next_rooms || (rooms[at] - handed);
      END IF;
    END LOOP;
    parties := next_parties;
    rooms := next_rooms;
  END LOOP;
END
$$;

-- Ends steps whose crashes are used up, as it did (20261228041100).
-- One a transaction, and before anything else that writes: no scope may be open, and the head
-- of one is a setting that its holder can empty, but the identifier of the transaction is not.
CREATE OR REPLACE FUNCTION queue.sweep(n integer) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off
  SET enable_sort = off
AS $$
DECLARE
  firm_steps uuid[];
  platform_steps uuid[];
BEGIN
  IF (n BETWEEN 1 AND 1000) IS NOT TRUE THEN
    RAISE EXCEPTION 'a sweep is of 1 to 1000 steps' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'a sweep runs where no scope is open' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a sweep is the first of its transaction that writes' USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT coalesce(array_agg(u.id), '{}') INTO firm_steps
    FROM (SELECT s.id FROM queue.step AS s
           WHERE s.state = 'ready' AND s.crashes = s.max_crashes
             AND (s.lease_until IS NULL OR s.lease_until <= now())
           ORDER BY s.lease_until LIMIT n FOR NO KEY UPDATE SKIP LOCKED) AS u;
  SELECT coalesce(array_agg(u.id), '{}') INTO platform_steps
    FROM (SELECT s.id FROM queue.platform_step AS s
           WHERE s.state = 'ready' AND s.crashes = s.max_crashes
             AND (s.lease_until IS NULL OR s.lease_until <= now())
           ORDER BY s.lease_until LIMIT n - cardinality(firm_steps) FOR NO KEY UPDATE SKIP LOCKED) AS u;
  PERFORM queue.steps_used_up(firm_steps, platform_steps);
  RETURN cardinality(firm_steps) + cardinality(platform_steps);
END
$$;

-- Fails jobs of firms whose work cannot go on, as it did (20261228071100).
-- One a transaction, and before anything else that writes: no scope may be open, and the head
-- of one is a setting that its holder can empty, but the identifier of the transaction is not.
CREATE OR REPLACE FUNCTION queue.job_settle(n integer) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off SET enable_sort = off SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  jobs uuid[];
  settled integer;
BEGIN
  IF (n BETWEEN 1 AND 1000) IS NOT TRUE THEN
    RAISE EXCEPTION 'a settling is of 1 to 1000 jobs' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'jobs are settled where no scope is open' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a settling is the first of its transaction that writes' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'jobs are settled in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT array_agg(o.id) INTO jobs
    FROM (SELECT j.id FROM identity.job AS j
           WHERE j.state IN ('queued', 'running')
             AND (SELECT true FROM queue.step AS s
                   WHERE s.firm_id = j.firm_id AND s.job_id = j.id AND s.state = 'failed' LIMIT 1)
             AND (SELECT true FROM queue.step AS s
                   WHERE s.firm_id = j.firm_id AND s.job_id = j.id AND s.state = 'ready'
                   ORDER BY s.step_key LIMIT 1) IS NULL
           ORDER BY j.state, j.id LIMIT n FOR NO KEY UPDATE SKIP LOCKED) AS o;
  UPDATE identity.job AS j SET state = 'failed', finished_at = clock_timestamp()
   WHERE j.id = ANY (jobs)
     AND (SELECT true FROM queue.step AS s
           WHERE s.firm_id = j.firm_id AND s.job_id = j.id AND s.state = 'ready'
           ORDER BY s.step_key LIMIT 1) IS NULL;
  GET DIAGNOSTICS settled = ROW_COUNT;
  RETURN settled;
END
$$;

-- And those of the platform (20261228091100).
-- One a transaction, and before anything else that writes: no scope may be open, and the head
-- of one is a setting that its holder can empty, but the identifier of the transaction is not.
CREATE OR REPLACE FUNCTION queue.platform_job_settle(n integer) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off SET enable_sort = off SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  jobs uuid[];
  settled integer;
BEGIN
  IF (n BETWEEN 1 AND 1000) IS NOT TRUE THEN
    RAISE EXCEPTION 'a settling is of 1 to 1000 jobs' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF platform.scope_kind() IS NOT NULL THEN
    RAISE EXCEPTION 'jobs are settled where no scope is open' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF pg_current_xact_id_if_assigned() IS NOT NULL THEN
    RAISE EXCEPTION 'a settling is the first of its transaction that writes' USING ERRCODE = 'active_sql_transaction';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'jobs are settled in a transaction that reads what is committed'
      USING ERRCODE = 'active_sql_transaction';
  END IF;
  SELECT array_agg(o.id) INTO jobs
    FROM (SELECT j.id FROM identity.platform_job AS j
           WHERE j.state IN ('queued', 'running')
             AND (SELECT true FROM queue.platform_step AS s
                   WHERE s.platform_job_id = j.id AND s.state = 'failed' LIMIT 1)
             AND (SELECT true FROM queue.platform_step AS s
                   WHERE s.platform_job_id = j.id AND s.state = 'ready'
                   ORDER BY s.firm_id, s.step_key LIMIT 1) IS NULL
           ORDER BY j.state, j.id LIMIT n FOR NO KEY UPDATE SKIP LOCKED) AS o;
  UPDATE identity.platform_job AS j SET state = 'failed', finished_at = clock_timestamp()
   WHERE j.id = ANY (jobs)
     AND (SELECT true FROM queue.platform_step AS s
           WHERE s.platform_job_id = j.id AND s.state = 'ready'
           ORDER BY s.firm_id, s.step_key LIMIT 1) IS NULL;
  GET DIAGNOSTICS settled = ROW_COUNT;
  RETURN settled;
END
$$;
-- migrate:down
