-- owner: rcm_owner_tables
-- migrate:up
CREATE SCHEMA files;
GRANT USAGE ON SCHEMA files TO rcm_application;

-- One row for each object in the store. It names the object and its key; the bytes are in the
-- store and the key is at the key service, and neither is here. The row is written before
-- that of its owner, in the same transaction, so nothing refers to the owner.
CREATE TABLE files.stored_object (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  firm_id uuid NOT NULL DEFAULT platform.scope_firm() REFERENCES identity.firm (id),
  -- Empty for an object that belongs to no single practice.
  practice_id uuid,
  -- The table of the owner, without its schema, and the row in it.
  owner_type text NOT NULL CONSTRAINT stored_object_owner_type CHECK (
    owner_type ~ '^[a-z][a-z0-9_]*$' AND pg_catalog.length(owner_type) BETWEEN 3 AND 40),
  owner_id uuid NOT NULL,
  object_token uuid NOT NULL,
  -- The bytes in the store, sealed.
  size bigint NOT NULL CONSTRAINT stored_object_size CHECK (size BETWEEN 0 AND 1099511627776),
  -- In the store's form, and made of the token by the database: nobody states another.
  location text NOT NULL GENERATED ALWAYS AS (
    pg_catalog.left(object_token::text, 2) || '/' || object_token::text) STORED
    CONSTRAINT stored_object_location CHECK (
    location ~ '^[0-9a-f]{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  -- The SHA-256 of the clear bytes.
  content_hash bytea NOT NULL CONSTRAINT stored_object_content_hash CHECK (
    pg_catalog.octet_length(content_hash) = 32),
  key_reference uuid NOT NULL,
  wrapped_by text NOT NULL GENERATED ALWAYS AS (
    CASE WHEN practice_id IS NULL THEN 'firm_key' ELSE 'practice_key' END) STORED,
  stored_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  last_checked_at timestamp with time zone,
  state text NOT NULL DEFAULT 'stored' CONSTRAINT stored_object_state CHECK (state IN ('stored', 'withheld')),
  CONSTRAINT stored_object_practice
    FOREIGN KEY (firm_id, practice_id) REFERENCES identity.practice (firm_id, id),
  -- Over firms the location is unique by the store's refusal of one that exists, and the
  -- reference by the key service: a firm does not feel here what another holds.
  CONSTRAINT stored_object_object_token UNIQUE (firm_id, object_token),
  CONSTRAINT stored_object_location_once UNIQUE (firm_id, location),
  CONSTRAINT stored_object_key_reference UNIQUE (firm_id, key_reference)
);
ALTER TABLE files.stored_object ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_select ON files.stored_object FOR SELECT TO rcm_application USING (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])));
CREATE POLICY rcm_application_insert ON files.stored_object FOR INSERT TO rcm_application WITH CHECK (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])));
CREATE POLICY rcm_application_update ON files.stored_object FOR UPDATE TO rcm_application USING (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[]))) WITH CHECK (firm_id = (select platform.scope_firm()) and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])));
GRANT SELECT ON files.stored_object TO rcm_application;
GRANT INSERT (firm_id, practice_id, owner_type, owner_id, object_token, size, content_hash, key_reference) ON files.stored_object TO rcm_application;
GRANT UPDATE (last_checked_at, state) ON files.stored_object TO rcm_application;
-- migrate:down
