-- owner: rcm_owner_queue
-- migrate:up
-- The functions by which waiting steps are handed out and kept (record 014 points 3 and 7).
-- A step is handed out with a lease and with a token that is told once: whoever holds the
-- token later opens the scope of the step's job, so only its hash is kept. Nothing here
-- tells whose a step is, what it works on or for which purpose. No role may call them yet:
-- each is for a process that comes with a login of its own.
--
-- The tables of steps are empty at one moment and long at the next, sooner than their
-- statistics follow, and a session keeps the plan it made for the empty one. So the three
-- read no table from end to end while there is an index, and the take and the sweep read
-- their rows from the index that has them in order, however few the server believes there are.
-- The take asks the same of every party, and so plans it once in a session.

-- How long a step is kept for whoever took it, from the moment of the take and of each
-- extension: the transaction may have begun long before, and waited. What is asked of a step
-- is asked as of the beginning, which can only leave one for the next take.
CREATE FUNCTION queue.lease_time() RETURNS interval
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
  RETURN '90 seconds'::interval;

-- Ends steps whose crashes are used up. The caller holds their locks and has tested them.
CREATE FUNCTION queue.steps_used_up(firm_steps uuid[], platform_steps uuid[]) RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE queue.step AS s
     SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now(),
         lease_until = NULL, lease_hash = NULL
   WHERE s.id = ANY (firm_steps);
  UPDATE queue.platform_step AS s
     SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now(),
         lease_until = NULL, lease_hash = NULL
   WHERE s.id = ANY (platform_steps);
END
$$;

-- Hands out up to n steps that are due, of one class and child program and of the kinds
-- that the caller can run. Each counts as a crash until its end says otherwise.
--
-- A party is a firm, or all steps of the platform that are of no firm together, named by
-- zeros. One that has as many steps running as the cap allows gets none. The others are
-- served in turn, whoever waited longest first, until n are handed out or none is left. A
-- step whose crashes are used up is ended on the way, up to a number of its own. A row that
-- another transaction holds is passed over and never waited for.
CREATE FUNCTION queue.take(of_class text, of_runtime text, kinds text[], n integer, firm_cap integer)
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

-- Keeps steps for whoever holds their tokens, and says of each what became of it:
-- "extended"; "held", when its own transaction has it; "ended", when its job is over; and
-- "gone" for a step that was taken again, that has ended, that is not there and that is not
-- the caller's, all with the same reads. A lease that has run out is still the caller's
-- until the step is taken again.
CREATE FUNCTION queue.extend(ids uuid[], tokens bytea[]) RETURNS TABLE (id uuid, answer text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET enable_seqscan = off
AS $$
DECLARE
  over constant text[] := '{done,failed,stopped}';
  given record;
  hash bytea;
  mine record;
  is_over boolean;
BEGIN
  -- Of two lengths, the shorter is filled up with nothing, which is refused.
  IF (cardinality(ids) <= 200 AND tokens IS NOT NULL) IS NOT TRUE
     OR EXISTS (SELECT FROM unnest(ids, tokens) AS pair (step, token)
                 WHERE pair.step IS NULL OR (octet_length(pair.token) = 32) IS NOT TRUE) THEN
    RAISE EXCEPTION 'an extension names at most 200 steps, each with its token of 32 bytes'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR given IN
    SELECT pair.step, pair.token FROM unnest(ids, tokens) WITH ORDINALITY AS pair (step, token, place)
     ORDER BY pair.step, pair.place
  LOOP
    id := given.step;
    hash := sha256(given.token);
    SELECT 'firm' AS side, s.firm_id, s.job_id AS job INTO mine
      FROM queue.step AS s WHERE s.id = given.step AND s.lease_hash = hash
       FOR NO KEY UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
      SELECT 'platform' AS side, s.firm_id, s.platform_job_id AS job INTO mine
        FROM queue.platform_step AS s WHERE s.id = given.step AND s.lease_hash = hash
         FOR NO KEY UPDATE SKIP LOCKED;
    END IF;
    IF NOT FOUND THEN
      -- Not to be locked, or not the caller's: the token says which, and nothing else does.
      answer := CASE
        WHEN EXISTS (SELECT FROM queue.step AS s WHERE s.id = given.step AND s.lease_hash = hash)
          OR EXISTS (SELECT FROM queue.platform_step AS s WHERE s.id = given.step AND s.lease_hash = hash)
        THEN 'held' ELSE 'gone' END;
      RETURN NEXT;
      CONTINUE;
    END IF;
    IF mine.side = 'firm' THEN
      SELECT j.state = ANY (over) INTO STRICT is_over
        FROM identity.job AS j WHERE j.firm_id = mine.firm_id AND j.id = mine.job;
    ELSE
      SELECT j.state = ANY (over) INTO STRICT is_over
        FROM identity.platform_job AS j WHERE j.id = mine.job;
    END IF;
    IF is_over THEN
      answer := 'ended';
    ELSIF mine.side = 'firm' THEN
      UPDATE queue.step AS s SET lease_until = greatest(s.lease_until, clock_timestamp() + queue.lease_time()) WHERE s.id = given.step;
      answer := 'extended';
    ELSE
      UPDATE queue.platform_step AS s SET lease_until = greatest(s.lease_until, clock_timestamp() + queue.lease_time()) WHERE s.id = given.step;
      answer := 'extended';
    END IF;
    RETURN NEXT;
  END LOOP;
END
$$;

-- Ends up to n steps whose crashes are used up and that nobody asks for any more, and says
-- how many.
CREATE FUNCTION queue.sweep(n integer) RETURNS integer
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
-- migrate:down
