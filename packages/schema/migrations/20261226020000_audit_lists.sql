-- owner: rcm_owner_tables
-- migrate:up
CREATE SCHEMA audit;
GRANT USAGE ON SCHEMA audit TO rcm_application, rcm_owner_audit;

-- The shipped lists of what an event may say. An operation brings its action.
CREATE TABLE audit.action (
  code text PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_.]{0,62}$'),
  class text NOT NULL CHECK (class IN ('change', 'view', 'list', 'export', 'other')),
  detail_keys text[] NOT NULL DEFAULT '{}' CHECK (
    pg_catalog.array_position(detail_keys, NULL) IS NULL
    AND (pg_catalog.cardinality(detail_keys) = 0
         OR pg_catalog.array_to_string(detail_keys, ',') ~ '^[a-z][a-z0-9_]{0,62}(,[a-z][a-z0-9_]{0,62})*$')
  )
);
GRANT SELECT ON audit.action TO rcm_application;
GRANT SELECT ON audit.action TO rcm_owner_audit;

CREATE TABLE audit.record_type (
  code text PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_.]{0,62}$'),
  of_practice boolean NOT NULL
);
GRANT SELECT ON audit.record_type TO rcm_application;
GRANT SELECT ON audit.record_type TO rcm_owner_audit;
INSERT INTO audit.record_type (code, of_practice)
VALUES ('account', false), ('practice', true), ('patient', true);

CREATE TABLE audit.reason_code (
  code text PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_.]{0,62}$')
);
GRANT SELECT ON audit.reason_code TO rcm_application;
GRANT SELECT ON audit.reason_code TO rcm_owner_audit;
-- migrate:down
