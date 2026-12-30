-- owner: rcm_owner_short
-- migrate:up
-- Keeps a challenge for 5 minutes, until that is a setting (record 056 point 7). It takes the raw
-- values and stores their hashes alone. Strangers ask for one, so there is a most that can be
-- live; callers at once can pass it by their number.
CREATE FUNCTION platform.challenge_keep(kind text, challenge text, pre_session text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- IS NOT TRUE: a null is neither.
  IF (challenge_keep.challenge ~ '^[A-Za-z0-9_-]{43}$'
      AND challenge_keep.pre_session ~ '^[A-Za-z0-9_-]{43}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'a challenge and the value of its browser are 32 bytes each, in base64url'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- What is past its time goes here, and not by a job alone: whoever fills the table empties it.
  -- One that another call has at this moment is left to it.
  WITH old AS MATERIALIZED (
    SELECT c.id FROM short.challenge AS c WHERE c.expires_at <= now()
     ORDER BY c.expires_at LIMIT 100 FOR NO KEY UPDATE SKIP LOCKED
  )
  DELETE FROM short.challenge AS c USING old WHERE c.id = old.id;
  IF (SELECT count(*) FROM short.challenge AS c WHERE c.expires_at > now()) >= 10000 THEN
    RAISE EXCEPTION 'too many challenges are live' USING ERRCODE = 'configuration_limit_exceeded';
  END IF;
  INSERT INTO short.challenge (kind, value_hash, pre_session_hash, expires_at)
  VALUES (challenge_keep.kind, sha256(convert_to(challenge_keep.challenge, 'UTF8')),
          sha256(convert_to(challenge_keep.pre_session, 'UTF8')),
          clock_timestamp() + interval '5 minutes');
END
$$;
GRANT EXECUTE ON FUNCTION platform.challenge_keep(text, text, text) TO rcm_sign_in;

-- Spends a challenge that nothing can come of, by removing it. One that is marked is spent.
CREATE FUNCTION platform.challenge_spend(kind text, challenge text, pre_session text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM short.challenge AS c
   WHERE c.kind = challenge_spend.kind
     AND c.value_hash = sha256(convert_to(challenge_spend.challenge, 'UTF8'))
     AND c.pre_session_hash = sha256(convert_to(challenge_spend.pre_session, 'UTF8'))
     AND c.expires_at > now() AND c.spent_by IS NULL;
  RETURN FOUND;
END
$$;
GRANT EXECUTE ON FUNCTION platform.challenge_spend(text, text, text) TO rcm_owner_scope;

-- Spends a challenge for a session that is to come, by marking it: one statement that names all
-- it is bound to, so that of any number at once one marks it. The mark and not the scope is the
-- proof that a sign-in began: going back to a savepoint takes it away, and nobody puts it back.
CREATE FUNCTION platform.challenge_mark(kind text, challenge text, pre_session text, by uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE short.challenge AS c SET spent_by = challenge_mark.by
   WHERE c.kind = challenge_mark.kind
     AND c.value_hash = sha256(convert_to(challenge_mark.challenge, 'UTF8'))
     AND c.pre_session_hash = sha256(convert_to(challenge_mark.pre_session, 'UTF8'))
     AND c.expires_at > now() AND c.spent_by IS NULL;
  RETURN FOUND;
END
$$;

-- Takes the marked one away at the end of its sign-in, and says whether it was there: so a
-- sign-in ends once.
CREATE FUNCTION platform.challenge_end(by uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM short.challenge AS c WHERE c.spent_by = challenge_end.by;
  RETURN FOUND;
END
$$;
GRANT EXECUTE ON FUNCTION platform.challenge_mark(text, text, text, uuid), platform.challenge_end(uuid)
  TO rcm_owner_scope;
-- migrate:down
