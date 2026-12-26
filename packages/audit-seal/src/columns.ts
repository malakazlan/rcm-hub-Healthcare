export type ColumnType =
  'uuid' | 'text' | 'text[]' | 'integer' | 'timestamp with time zone' | 'bytea' | 'inet' | 'jsonb';

export interface Column {
  name: string;
  /** The type as PostgreSQL writes it. */
  type: ColumnType;
  /** The table refuses a row without it, and so does the encoding. */
  required: boolean;
}

/**
 * The columns of `audit.event`, in the order of the table and of the encoding. A test of
 * the schema compares them with the database. A change here is another format: it takes a
 * new version byte, and what is sealed already keeps the old one.
 */
export const eventColumns = [
  { name: 'id', type: 'uuid', required: true },
  { name: 'firm_id', type: 'uuid', required: true },
  { name: 'practice_id', type: 'uuid', required: false },
  { name: 'practice_identifier', type: 'uuid', required: false },
  { name: 'occurred_at', type: 'timestamp with time zone', required: true },
  { name: 'actor_identifier', type: 'uuid', required: false },
  { name: 'actor_roles', type: 'text[]', required: false },
  { name: 'job_id', type: 'uuid', required: false },
  { name: 'on_behalf', type: 'text', required: true },
  { name: 'agent_task_id', type: 'uuid', required: false },
  { name: 'agent_turn_id', type: 'uuid', required: false },
  { name: 'instruction_entry_id', type: 'uuid', required: false },
  { name: 'instruction_entry_hash', type: 'bytea', required: false },
  { name: 'support_grant_id', type: 'uuid', required: false },
  { name: 'tool', type: 'text', required: false },
  { name: 'action', type: 'text', required: true },
  { name: 'record_type', type: 'text', required: false },
  { name: 'record_identifier', type: 'uuid', required: false },
  { name: 'patient_identifier', type: 'uuid', required: false },
  { name: 'page_number', type: 'integer', required: false },
  { name: 'outcome', type: 'text', required: true },
  { name: 'session_id', type: 'uuid', required: false },
  { name: 'source_address', type: 'inet', required: false },
  { name: 'country', type: 'text', required: false },
  { name: 'reason_code', type: 'text', required: false },
  { name: 'restricted_entry_id', type: 'uuid', required: false },
  { name: 'restricted_entry_hash', type: 'bytea', required: false },
  { name: 'record_version_before', type: 'integer', required: false },
  { name: 'record_version_after', type: 'integer', required: false },
  { name: 'content_hash', type: 'bytea', required: false },
  { name: 'second_person_identifier', type: 'uuid', required: false },
  { name: 'record_count', type: 'integer', required: false },
  { name: 'record_list', type: 'uuid', required: false },
  { name: 'part_count', type: 'integer', required: true },
  { name: 'detail', type: 'jsonb', required: false },
] as const satisfies readonly Column[];

/** The columns of `audit.event_record`, in their order, without the key of the event. */
export const recordColumns = [
  { name: 'position', type: 'integer', required: true },
  { name: 'firm_id', type: 'uuid', required: true },
  { name: 'practice_id', type: 'uuid', required: false },
  { name: 'record_type', type: 'text', required: true },
  { name: 'record_identifier', type: 'uuid', required: true },
  { name: 'patient_identifier', type: 'uuid', required: false },
] as const satisfies readonly Column[];
