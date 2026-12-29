import type { Code, Fields } from '@rcm/logger';

/**
 * Why a call has no answer that can be used. It holds words and numbers for the log, and never
 * a byte of what was sent or received. It does not leave this package.
 */
export class NoAnswer extends Error {
  override readonly name = 'NoAnswer';
  /** The door was not reached or kept silent, or it said what no door of ours says. */
  readonly code: Extract<Code, `key_client.${string}`>;
  readonly fields: Pick<Fields, 'why' | 'reason' | 'status'>;
  /** The connection was reset or closed before one byte of an answer came. */
  readonly isUnanswered: boolean;

  constructor(code: NoAnswer['code'], fields: NoAnswer['fields'], isUnanswered = false) {
    super('the key service gave no answer');
    this.code = code;
    this.fields = fields;
    this.isUnanswered = isUnanswered;
  }
}

/** A code of the runtime in a form that the log takes. */
const nameOf = (code: unknown): string =>
  typeof code === 'string' && /^(?=.{4,40}$)(?:E[A-Z0-9]+|[A-Z]+(?:_[A-Z0-9]+)+)$/.test(code)
    ? code
    : 'unknown';

export const silent = (why: string): NoAnswer => new NoAnswer('key_client.silent', { why });
export const silentBy = (error: unknown): NoAnswer =>
  silent(nameOf((error as { code?: unknown }).code));
export const defect = (reason: string, status?: number): NoAnswer =>
  new NoAnswer('key_client.defect', { reason, ...(status === undefined ? {} : { status }) });
