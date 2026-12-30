import type { $ZodObject, $ZodType } from 'zod/v4/core';
import type { NoAuditReason, NoChangeAuditReason, NoPermissionReason } from './reasons.ts';

/** Who may call an operation. */
export const callers = Object.freeze([
  'session',
  'portal',
  'support',
  'emergency',
  'job',
  'agent',
  'operator',
  'machine',
] as const);
export type Caller = (typeof callers)[number];

/** The states of a firm in which an operation can run. Nothing runs for a closed firm. */
export const firmStates = Object.freeze([
  'setup',
  'active',
  'suspended_contract',
  'suspended_security',
  'leaving',
] as const);
export type FirmState = (typeof firmStates)[number];

/**
 * What a call touches: the firm as a whole, or practices, and records of the one or the others.
 * The records decide nothing: the event of the call names the first of them. A record beside the
 * firm is of a type that is not of a practice, such as an account or a session. One of a practice,
 * such as a part or an upload, is refused by the audit trail where no practice stands with it.
 */
export type Target =
  | { firm: true; records?: { type: string; id: string }[] }
  | { practices: string[]; records?: { type: string; id: string }[] };

/** A Zod object whose parsed value is a `Value`. */
export type Schema<Value> = $ZodObject & $ZodType<Value>;

/** `Context` is what the caller of the handler gives it beside the input. */
export type Handler<Input, Output, Context = unknown> = (
  input: Input,
  context: Context,
) => Promise<Output>;

/**
 * One function of the product, with everything it is held to. Every field is written, also
 * when it is "none": a rule that was left out cannot be told from one that was forgotten.
 */
export interface Operation<Input = unknown, Output = unknown, Context = unknown> {
  name: string;
  context: string;
  kind: 'read' | 'change' | 'system';
  permission: string | { anyOf: [string, string, ...string[]] } | { none: NoPermissionReason };
  callers: [Caller, ...Caller[]];
  runsIn: [FirmState, ...FirmState[]];
  target: (input: Input) => Target;
  idempotency: 'client_key' | 'execution_key' | 'step_key' | 'none';
  input: Schema<Input>;
  output: Schema<Output>;
  audit: { action: string } | { none: NoAuditReason | NoChangeAuditReason };
  freshness: 'none' | 'recent' | 'new';
  /** Whether a call counts as activity of the session. */
  activity: boolean;
  // Later modules enforce these. Until then each holds the one value shown.
  proof: 'none';
  secondPerson: 'none';
  locks: [];
  tableUses: 'unbounded';
  access: [];
  ports: [];
  agentText: [];
  inverse: 'none';
  agent: 'never';
  limit: 'none';
  handler: Handler<Input, Output, Context>;
}
