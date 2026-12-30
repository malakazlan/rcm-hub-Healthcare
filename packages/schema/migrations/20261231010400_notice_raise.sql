-- owner: rcm_owner_notice
-- migrate:up
-- Keeps a notice of something that happened, in the transaction in which it does (FR-P5-005),
-- and lists it for each of its readers. Its caller says what happened and never who is told:
-- that is worked out here, from the released rules of the kind and the roles of the firm of the
-- scope, as they are now. A notice of an event that has one already is not written again, and
-- one that nobody reads is kept all the same (ST-P5-04, ST-P5-02). It writes no audit event:
-- that of the act is its caller's.
CREATE FUNCTION platform.notice_raise(kind text, practice uuid, subject_type text, subject_id uuid,
    event_count integer, event_date date, source_key text) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  firm constant uuid := platform.scope_firm();
  scope constant text := platform.scope_kind();
  -- Nobody in the step of a job: who started it did not do what the step finds.
  actor constant uuid := CASE WHEN scope = 'staff' THEN platform.scope_account() END;
  rules smallint[];
  recipients text[];
  raised uuid;
BEGIN
  IF (scope = 'job' OR (scope = 'staff' AND platform.scope_origin() = 'person')) IS NOT TRUE THEN
    RAISE EXCEPTION 'a notice is raised by a person of the staff or by a job'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Read once: a release that ends beside this changes nothing of it halfway.
  SELECT array_agg(r.rule_no), array_agg(r.recipient) INTO rules, recipients
    FROM notice.kind_recipient AS r
   WHERE r.kind_code = notice_raise.kind AND r.state = 'in_force';
  -- Neither of the two is something that its caller could put right: each is a defect.
  IF rules IS NULL THEN
    RAISE EXCEPTION 'the kind of notice is not ready'
      USING ERRCODE = 'object_not_in_prerequisite_state', CONSTRAINT = 'notice_not_ready';
  END IF;
  IF 'user' = ANY (recipients) AND notice_raise.subject_type IS DISTINCT FROM 'account' THEN
    RAISE EXCEPTION 'the kind of notice tells the user that it is about'
      USING ERRCODE = 'data_exception', CONSTRAINT = 'notice_user';
  END IF;

  INSERT INTO notice.notification AS n
    (firm_id, practice_id, kind_code, subject_type, subject_id, event_count, event_date, source_key)
  VALUES (firm, notice_raise.practice, notice_raise.kind, notice_raise.subject_type, notice_raise.subject_id,
          notice_raise.event_count, notice_raise.event_date, notice_raise.source_key)
  ON CONFLICT ON CONSTRAINT notification_once DO NOTHING
  RETURNING n.id INTO raised;
  IF raised IS NULL THEN
    SELECT n.id INTO raised FROM notice.notification AS n
     WHERE n.firm_id = firm AND n.kind_code = notice_raise.kind AND n.source_key = notice_raise.source_key;
    RETURN raised;
  END IF;

  -- One statement, so that who holds a role is of one moment. A suspension keeps nobody from a
  -- notice (FR-P5-022).
  INSERT INTO notice.delivery (firm_id, notification_id, account_id, rule_no)
  SELECT firm, raised, a.id, min(named.rule_no)
    FROM (SELECT r.rule_no, notice_raise.subject_id AS account_id, false AS by_role
            FROM unnest(rules, recipients) AS r (rule_no, recipient)
           WHERE r.recipient = 'user'
          UNION ALL
          SELECT r.rule_no, g.account_id, true
            FROM unnest(rules, recipients) AS r (rule_no, recipient)
            JOIN identity.role_grant AS g
              ON g.role_code = CASE r.recipient
                   WHEN 'firm_administrators' THEN 'firm_administrator'
                   WHEN 'other_firm_administrators' THEN 'firm_administrator'
                   WHEN 'compliance_reviewers' THEN 'compliance_reviewer' END
           WHERE g.firm_id = firm AND g.state = 'in_force'
             AND (r.recipient <> 'other_firm_administrators' OR g.account_id IS DISTINCT FROM actor)
         ) AS named
    JOIN identity.account AS a ON a.id = named.account_id
   WHERE a.firm_id = firm AND a.state <> 'deactivated' AND (a.kind = 'firm_user' OR NOT named.by_role)
   GROUP BY a.id;
  RETURN raised;
END
$$;

GRANT EXECUTE ON FUNCTION platform.notice_raise(text, uuid, text, uuid, integer, date, text) TO rcm_application, rcm_job_interactive, rcm_job_normal, rcm_job_bulk;
-- migrate:down
