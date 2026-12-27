-- owner: rcm_owner_tables
-- migrate:up
-- The operations of the product, as the last release left them. One step of a release
-- writes this list and audit.action, acting as their owner; a role that logs in reads.
CREATE TABLE platform.operation (
  -- The limits are those of the catalogue: 80 characters, four parts of 32, and no two
  -- underscores in a row, which stand for a dot in the name of a tool.
  name text PRIMARY KEY CONSTRAINT operation_name CHECK (
    name ~ '^[a-z][a-z0-9_]{0,31}(\.[a-z][a-z0-9_]{0,31}){1,3}$'
    AND name !~ '__' AND pg_catalog.length(name) <= 80),
  -- A caller needs one of them; empty when the operation asks for none.
  permissions text[] NOT NULL CONSTRAINT operation_permissions CHECK (
    pg_catalog.cardinality(permissions) <= 10
    AND (pg_catalog.cardinality(permissions) = 0
         OR (pg_catalog.array_to_string(permissions, ',')
               ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+(,[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+)*$'
             -- Each element is one code, none is empty, and none is there twice.
             AND pg_catalog.cardinality(pg_catalog.string_to_array(
                   pg_catalog.array_to_string(permissions, ','), ','))
                 = pg_catalog.cardinality(permissions)
             AND pg_catalog.array_to_string(permissions, ',') !~ '(^|,)([^,]+),(.*,)?\2(,|$)'))),
  -- Empty when it is no tool of the agent.
  agent_tool_kind text CONSTRAINT operation_agent_tool_kind CHECK (
    agent_tool_kind IN ('read', 'light_change', 'work_change')),
  -- The commit that shipped the row as it stands.
  release text NOT NULL CONSTRAINT operation_release CHECK (release ~ '^[0-9a-f]{7,40}$')
);
GRANT SELECT ON platform.operation TO rcm_application;
GRANT SELECT ON platform.operation TO rcm_emergency;

-- An action is never taken off its list, because old events carry it: it is retired.
ALTER TABLE audit.action ADD COLUMN retired boolean NOT NULL DEFAULT false;

-- What an old event says must stay what it said: an action is added, gets more detail keys
-- or is retired, and nothing else. The step of a release holds to this by itself; here it
-- holds for every statement of every role but a superuser. The limit: the owner of the table
-- can still switch the triggers off or drop them. The check of the catalogue then says so,
-- and nothing here stops an owner who sets out to do it.
CREATE FUNCTION platform.audit_action_kept() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF TG_OP <> 'UPDATE' THEN
      RAISE EXCEPTION 'an action is never taken off the list: retire it'
        USING ERRCODE = 'restrict_violation';
    ELSIF NEW.code <> OLD.code OR NEW.class <> OLD.class THEN
      RAISE EXCEPTION 'an action keeps its code and its class: give what is new a code of its own'
        USING ERRCODE = 'restrict_violation';
    ELSIF NOT (NEW.detail_keys @> OLD.detail_keys) THEN
      RAISE EXCEPTION 'an action keeps its detail keys: old events hold them'
        USING ERRCODE = 'restrict_violation';
    ELSIF OLD.retired AND NOT NEW.retired THEN
      RAISE EXCEPTION 'a retired action stays retired: give what is new a code of its own'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER action_only_grows BEFORE UPDATE OR DELETE ON audit.action
  FOR EACH ROW EXECUTE FUNCTION platform.audit_action_kept();
CREATE TRIGGER action_never_emptied BEFORE TRUNCATE ON audit.action
  FOR EACH STATEMENT EXECUTE FUNCTION platform.audit_action_kept();
-- migrate:down
