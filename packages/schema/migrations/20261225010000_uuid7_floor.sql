-- owner: rcm_owner_tables
-- migrate:up
CREATE FUNCTION platform.uuid7_floor(instant timestamptz) RETURNS uuid
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  RETURN (lpad(to_hex(floor(extract(epoch FROM instant) * 1000)::bigint), 12, '0') || repeat('0', 20))::uuid;
COMMENT ON FUNCTION platform.uuid7_floor(timestamptz) IS 'The smallest version 7 id of a millisecond: where a month of a monthly table begins';
-- migrate:down
