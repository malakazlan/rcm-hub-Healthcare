import type { RefusalReason } from '@rcm/file-child-contract';

/** Ends the check of a file with a reason. It is an answer, not a failure of the child. */
export class Refusal extends Error {
  readonly reason: RefusalReason;

  constructor(reason: RefusalReason) {
    super(reason);
    this.reason = reason;
  }
}

/** Refuses the file as broken unless it is as it has to be. */
export function intact(condition: boolean): asserts condition {
  if (!condition) throw new Refusal('broken');
}
