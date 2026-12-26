-- owner: rcm_owner_tables
-- migrate:up
-- The event. It holds identifiers, codes, counts, instants and hashes, and no words: an
-- identifier is a uuid, an address an inet, a hash 32 bytes, and each text is a code that
-- a list or a pattern holds. It refers to nothing of a firm but the firm: it outlives
-- every row it names.
CREATE TABLE audit.event (
  id uuid NOT NULL DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL REFERENCES identity.firm (id),
  practice_id uuid,
  practice_identifier uuid,
  occurred_at timestamp with time zone NOT NULL,
  actor_identifier uuid,
  actor_roles text[] CHECK (
    pg_catalog.array_position(actor_roles, NULL) IS NULL
    AND pg_catalog.array_to_string(actor_roles, ',') ~ '^[a-z_]{1,40}(,[a-z_]{1,40})*$'
  ),
  job_id uuid,
  on_behalf text NOT NULL CHECK (on_behalf IN ('none', 'agent', 'support')),
  agent_task_id uuid,
  agent_turn_id uuid,
  instruction_entry_id uuid,
  instruction_entry_hash bytea CHECK (pg_catalog.octet_length(instruction_entry_hash) = 32),
  support_grant_id uuid,
  tool text CHECK (tool ~ '^[a-z][a-z0-9_.]{0,62}$'),
  action text NOT NULL REFERENCES audit.action (code),
  record_type text REFERENCES audit.record_type (code),
  record_identifier uuid,
  patient_identifier uuid,
  page_number integer CHECK (page_number > 0),
  outcome text NOT NULL CHECK (outcome IN ('done', 'refused', 'failed')),
  session_id uuid,
  source_address inet,
  country text CHECK (country ~ '^[A-Z]{2}$'),
  reason_code text REFERENCES audit.reason_code (code),
  restricted_entry_id uuid,
  restricted_entry_hash bytea CHECK (pg_catalog.octet_length(restricted_entry_hash) = 32),
  record_version_before integer CHECK (record_version_before >= 0),
  record_version_after integer CHECK (record_version_after >= 0),
  content_hash bytea CHECK (pg_catalog.octet_length(content_hash) = 32),
  second_person_identifier uuid,
  record_count integer CHECK (record_count >= 0),
  record_list uuid,
  part_count integer NOT NULL CHECK (part_count >= 0),
  -- One level of names. A value is a number, a truth value, nothing, or a text without a
  -- space, or a list of at most 100 of these: so it holds no words.
  detail jsonb CHECK (
    pg_catalog.jsonb_typeof(detail) = 'object'
    -- A value, or each thing of a value that is a list: the path opens a list by itself.
    -- The type and the size are asked as values of their own, or the question would be
    -- put to each thing in a list and never to the list.
    AND NOT pg_catalog.jsonb_path_exists(detail, '$.*[*].type() ? (@ == "object" || @ == "array")')
    AND NOT pg_catalog.jsonb_path_exists(detail, '$.*.size() ? (@ > 100)')
    AND NOT pg_catalog.jsonb_path_exists(
      detail, '$.** ? (@.type() == "string" && !(@ like_regex "^[A-Za-z0-9_.:+-]{1,64}$"))')
  ),
  PRIMARY KEY (id)
) PARTITION BY RANGE (id);
ALTER TABLE audit.event ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_owner_audit_insert ON audit.event FOR INSERT TO rcm_owner_audit WITH CHECK (firm_id = (select platform.scope_firm()));
GRANT INSERT ON audit.event TO rcm_owner_audit;
-- migrate:down
