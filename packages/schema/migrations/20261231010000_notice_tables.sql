-- owner: rcm_owner_tables
-- migrate:up
CREATE SCHEMA notice;
GRANT USAGE ON SCHEMA notice TO rcm_owner_notice;

-- Something happened that somebody is told of (FR-P5-005): one row for each event and kind,
-- whether anybody was there to tell or not (ST-P5-02). It refers to what it tells of and holds
-- no copy of it.
CREATE TABLE notice.notification (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  -- Of what it tells of, where that is of one.
  practice_id uuid,
  kind_code text NOT NULL CONSTRAINT notification_kind_code CHECK (kind_code ~ '^NT-[0-9]{2,3}$'),
  subject_type text NOT NULL CONSTRAINT notification_subject_type CHECK (
    subject_type ~ '^[a-z][a-z0-9_]*$' AND pg_catalog.length(subject_type) BETWEEN 3 AND 40),
  -- No foreign key: a notice tells of rows of many tables.
  subject_id uuid NOT NULL,
  event_count integer NOT NULL CONSTRAINT notification_event_count CHECK (event_count > 0),
  -- For the wording. Never a date of a claim or of a patient.
  event_date date,
  -- What the event is known by to whoever raised it.
  source_key text NOT NULL CONSTRAINT notification_source_key CHECK (
    pg_catalog.length(source_key) BETWEEN 1 AND 120),
  raised_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  state text NOT NULL DEFAULT 'raised' CONSTRAINT notification_state CHECK (
    state IN ('raised', 'delivered', 'closed', 'expired')),
  version integer NOT NULL DEFAULT 1 CONSTRAINT notification_version CHECK (version > 0),
  -- For the reference of a delivery.
  CONSTRAINT notification_of_firm UNIQUE (firm_id, id),
  -- The same event raises one, also in the next release (ST-P5-04).
  CONSTRAINT notification_once UNIQUE (firm_id, kind_code, source_key),
  CONSTRAINT notification_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id)
);
ALTER TABLE notice.notification ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_notice_select ON notice.notification FOR SELECT TO rcm_owner_notice USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_notice_insert ON notice.notification FOR INSERT TO rcm_owner_notice WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON notice.notification TO rcm_owner_notice;
GRANT INSERT ON notice.notification TO rcm_owner_notice;

-- That a notice is there for one account, and whether it was opened.
CREATE TABLE notice.delivery (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  notification_id uuid NOT NULL,
  account_id uuid NOT NULL,
  -- The rule of the kind that named the account, the first where there are more.
  rule_no smallint NOT NULL CONSTRAINT delivery_rule_no CHECK (rule_no BETWEEN 1 AND 20),
  channel text NOT NULL DEFAULT 'in_app' CONSTRAINT delivery_channel CHECK (channel IN ('in_app')),
  queued_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  opened_at timestamp with time zone,
  state text NOT NULL DEFAULT 'listed' CONSTRAINT delivery_state CHECK (state IN ('listed', 'opened')),
  version integer NOT NULL DEFAULT 1 CONSTRAINT delivery_version CHECK (version > 0),
  CONSTRAINT delivery_opened CHECK ((state = 'opened') = (opened_at IS NOT NULL)),
  CONSTRAINT delivery_once UNIQUE (firm_id, notification_id, account_id, channel),
  CONSTRAINT delivery_notification
    FOREIGN KEY (firm_id, notification_id) REFERENCES notice.notification (firm_id, id),
  CONSTRAINT delivery_account
    FOREIGN KEY (firm_id, account_id) REFERENCES identity.account (firm_id, id)
);
ALTER TABLE notice.delivery ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_notice_select ON notice.delivery FOR SELECT TO rcm_owner_notice USING (firm_id = (select platform.scope_firm()));
CREATE POLICY rcm_owner_notice_insert ON notice.delivery FOR INSERT TO rcm_owner_notice WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT SELECT ON notice.delivery TO rcm_owner_notice;
GRANT INSERT ON notice.delivery TO rcm_owner_notice;

-- Whom each kind of notice tells (FR-P5-001). A step of a release writes it as its owner, for
-- the kinds that have their wording; it withdraws a row and removes none. The function that
-- raises a notice reads it here, so that no caller says who is told.
CREATE TABLE notice.kind_recipient (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  kind_code text NOT NULL CONSTRAINT kind_recipient_kind_code CHECK (kind_code ~ '^NT-[0-9]{2,3}$'),
  rule_no smallint NOT NULL CONSTRAINT kind_recipient_rule_no CHECK (rule_no BETWEEN 1 AND 20),
  -- Those that platform.notice_raise knows how to find.
  recipient text NOT NULL CONSTRAINT kind_recipient_recipient CHECK (
    recipient IN ('user', 'other_firm_administrators', 'firm_administrators', 'compliance_reviewers')),
  -- The commit that brought it.
  release text NOT NULL CONSTRAINT kind_recipient_release CHECK (release ~ '^[0-9a-f]{7,40}$'),
  state text NOT NULL CONSTRAINT kind_recipient_state CHECK (state IN ('in_force', 'withdrawn'))
);
CREATE UNIQUE INDEX kind_recipient_in_force ON notice.kind_recipient (kind_code, rule_no, recipient)
  WHERE state = 'in_force';
GRANT SELECT ON notice.kind_recipient TO rcm_owner_notice;
-- migrate:down
