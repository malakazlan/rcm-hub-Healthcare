-- owner: rcm_owner_notice
-- migrate:up
-- What a person does with the notices that were told to them (FR-P5-002). Each function takes
-- the reader and the firm from the scope, and neither from its caller.
CREATE FUNCTION platform.notice_scope_checked() RETURNS void
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (platform.scope_kind() = 'staff' AND platform.scope_origin() = 'person') IS NOT TRUE THEN
    RAISE EXCEPTION 'notices are read and opened by a person of the staff'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

-- A page of the notices of the last 90 days (FR-P5-015), newest first: those older than the
-- delivery `before`, which is one of the reader. A delivery is written with its notice, so its
-- time is that of the notice. One of a practice is there while the scope holds the practice: what
-- the reader may see now counts, and not what they could when it was raised (SR-P5-08). The 90
-- days are counted from the time of the statement, which an index can be asked with: with a clock
-- that runs on, each older one would be read to be passed over.
CREATE FUNCTION platform.notices_of_self(before uuid, page integer) RETURNS TABLE (
  id uuid, kind_code text, event_count integer, event_date date,
  raised_at timestamp with time zone, opened_at timestamp with time zone
)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
-- The names of what is returned are names of columns too: a name without its owner is the column's.
#variable_conflict use_column
<<listing>>
DECLARE
  firm constant uuid := platform.scope_firm();
  reader constant uuid := platform.scope_account();
  every_practice constant boolean := platform.scope_all();
  practices constant uuid[] := platform.scope_practices();
  -- Where the page before ended.
  last_at timestamp with time zone := 'infinity';
  last_id uuid;
BEGIN
  PERFORM platform.notice_scope_checked();
  IF (notices_of_self.page BETWEEN 1 AND 50) IS NOT TRUE THEN
    RAISE EXCEPTION 'a page has 1 to 50 notices' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF notices_of_self.before IS NOT NULL THEN
    SELECT d.queued_at, d.id INTO last_at, last_id
      FROM notice.delivery AS d
     WHERE d.id = notices_of_self.before AND d.firm_id = listing.firm AND d.account_id = listing.reader
       AND d.channel = 'in_app';
    -- One of somebody else, one of another firm and none are one answer.
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a page goes on from a notice of the reader'
        USING ERRCODE = 'invalid_parameter_value', CONSTRAINT = 'notice_before';
    END IF;
  END IF;
  RETURN QUERY
    SELECT d.id, n.kind_code, n.event_count, n.event_date, n.raised_at, d.opened_at
      FROM notice.delivery AS d
      JOIN notice.notification AS n ON n.firm_id = d.firm_id AND n.id = d.notification_id
     WHERE d.firm_id = listing.firm AND d.account_id = listing.reader AND d.channel = 'in_app'
       AND d.queued_at > statement_timestamp() - interval '90 days'
       AND (d.queued_at, d.id) < (listing.last_at, listing.last_id)
       AND (n.practice_id IS NULL OR listing.every_practice OR n.practice_id = ANY (listing.practices))
     ORDER BY d.queued_at DESC, d.id DESC
     LIMIT notices_of_self.page;
END
$$;

-- How many of those that the list would show are not opened.
CREATE FUNCTION platform.notices_unopened_of_self() RETURNS integer
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  reader constant uuid := platform.scope_account();
  every_practice constant boolean := platform.scope_all();
  practices constant uuid[] := platform.scope_practices();
BEGIN
  PERFORM platform.notice_scope_checked();
  RETURN (
    SELECT count(*)
      FROM notice.delivery AS d
      JOIN notice.notification AS n ON n.firm_id = d.firm_id AND n.id = d.notification_id
     WHERE d.firm_id = firm AND d.account_id = reader AND d.channel = 'in_app' AND d.state = 'listed'
       AND d.queued_at > statement_timestamp() - interval '90 days'
       AND (n.practice_id IS NULL OR every_practice OR n.practice_id = ANY (practices)));
END
$$;

-- Marks a delivery of the reader as opened, and answers it. One of somebody else, one of another
-- firm and none are one answer, which is null. One that is open stays as it was opened.
CREATE FUNCTION platform.notice_open_of_self(delivery uuid) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  reader constant uuid := platform.scope_account();
BEGIN
  PERFORM platform.notice_scope_checked();
  UPDATE notice.delivery AS d
     SET state = 'opened', opened_at = clock_timestamp(), version = d.version + 1
   WHERE d.id = notice_open_of_self.delivery AND d.firm_id = firm AND d.account_id = reader
     AND d.channel = 'in_app' AND d.state = 'listed';
  RETURN (
    SELECT d.id FROM notice.delivery AS d
     WHERE d.id = notice_open_of_self.delivery AND d.firm_id = firm AND d.account_id = reader
       AND d.channel = 'in_app');
END
$$;

GRANT EXECUTE ON FUNCTION platform.notices_of_self(uuid, integer), platform.notices_unopened_of_self(), platform.notice_open_of_self(uuid) TO rcm_application;
-- migrate:down
