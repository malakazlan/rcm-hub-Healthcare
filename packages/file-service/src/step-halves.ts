import type {
  Act,
  ActStepTransaction,
  StepEnd,
  StepPrincipal,
  StepRecord,
  StepRefusal,
  StepResult,
  StepTransaction,
} from '@rcm/data';

export type Stored<T> = { value: T } & StepEnd & { recorded?: StepRecord };

/**
 * The two transactions of a step whose work lies outside of any, under the one lease of it
 * (record 014). Whoever takes the step gives them.
 */
export interface Halves {
  /** Runs work in the scope of the step and commits it. The lease stays. */
  begin: <T>(
    work: (tx: StepTransaction) => Promise<T>,
  ) => Promise<{ answer: 'begun'; value: T } | { answer: StepRefusal }>;
  /** Keeps the lease. The work asks for it itself, before each long call and during it. */
  extend: () => Promise<'extended' | 'ended'>;
  /** Runs work in the scope of the step and ends the step with it, as `actStep` does. */
  store: <T>(
    act: Act,
    work: (tx: ActStepTransaction) => Promise<Stored<T>>,
    whenUsedUp?: (tx: ActStepTransaction) => Promise<void>,
  ) => Promise<StepResult<T>>;
}

/** How often the lease is kept while a call takes its time. */
const leaseKeptMs = 30_000;
/** When the step of a firm that is not active comes again. */
const firmWaitSeconds = 900;

/** The lease ended while the work outside ran: nothing more is written of it. */
export class LeaseEnded extends Error {}

export type Bar = 'firm_state' | 'denied';
/** The step opened for its end, and may not do what it came for. */
class Barred extends Error {
  readonly by: Bar;
  constructor(by: Bar) {
    super(by);
    this.by = by;
  }
}
/** Why a step may not work on a file now. Both halves ask (ADR 014). */
export function barOf({ firmState, permissions }: StepPrincipal): Bar | null {
  if (firmState !== 'active') return 'firm_state';
  return permissions.some(({ name }) => name === 'file.upload') ? null : 'denied';
}

/**
 * Runs a long call with the lease kept before it and while it runs. The call is waited for in
 * any case, so that nothing of it goes on when its directory is removed.
 */
export async function underLease<T>(
  { halves }: { halves: Halves },
  run: () => Promise<T>,
): Promise<T> {
  if ((await halves.extend()) === 'ended') throw new LeaseEnded();
  const lease: { hasEnded: boolean; asked: Promise<void> | null } = {
    ...{ hasEnded: false, asked: null },
  };
  const timer = setInterval(() => {
    // Two at once would meet each other at the step.
    lease.asked ??= halves
      .extend()
      .then(
        (answer) => {
          lease.hasEnded ||= answer === 'ended';
        },
        // Not known: the next one asks again, and the end of the step tests the lease itself.
        () => undefined,
      )
      .finally(() => {
        lease.asked = null;
      });
  }, leaseKeptMs);
  let value: T;
  try {
    value = await run();
  } finally {
    clearInterval(timer);
    await lease.asked;
  }
  if (lease.hasEnded) throw new LeaseEnded();
  return value;
}

/** Work that decides nothing of the file: its step comes again, or has failed. */
export const again = (waitSeconds: number) => (): Promise<Stored<null>> =>
  Promise.resolve({
    ...{ value: null, end: 'retry', waitSeconds, counted: false },
    recorded: 'nothing',
  });
export const givenUp = (): Promise<Stored<null>> =>
  Promise.resolve({ value: null, end: 'fail', recorded: 'failed' });

/** What changed while a step was opened is asked for again, at once and once. */
export async function onceMore<T extends { answer: string }>(run: () => Promise<T>): Promise<T> {
  const result = await run();
  return result.answer === 'changed' ? run() : result;
}

/** How a step ends whatever its work is. */
export type StepOutcome =
  /** Nothing was decided: the step comes again. */
  | { outcome: 'again' }
  /** Whoever brought the file may not upload any more. The step has failed. */
  | { outcome: 'denied' }
  /** The end of the step was not kept. */
  | { outcome: 'not_stored'; because: StepRefusal };

export interface EndedStep {
  /** What each event of the step is about. */
  about: NonNullable<Act['subject']>;
  /** The acts under which it waits and has failed. */
  acts: { waiting: string; failed: string };
  onDenied: () => void;
}

/** The second half of a step: each way in which it ends is one transaction with its event. */
export function stepEnds<Outcome>(halves: Halves, { about, acts, onDenied }: EndedStep) {
  /** Ends the step, and says what became of that when it was not kept. */
  async function endedWith<T>(
    action: string,
    work: (tx: ActStepTransaction) => Promise<Stored<T>>,
    outcomeOf: (value: T, isLast: boolean) => Outcome | StepOutcome,
    whenUsedUp?: (tx: ActStepTransaction) => Promise<void>,
  ): Promise<Outcome | StepOutcome> {
    const act = { action, subject: about };
    const result = await onceMore(() => halves.store(act, work, whenUsedUp));
    return 'value' in result
      ? outcomeOf(result.value, result.answer === 'failed')
      : { outcome: 'not_stored', because: result.answer };
  }

  /** The same for a step that may work on the file still, or its end when it may not. */
  const stored: typeof endedWith = async (action, work, outcomeOf, whenUsedUp) => {
    const tested: typeof work = (tx) => {
      const bar = barOf(tx.principal);
      if (bar !== null) throw new Barred(bar);
      return work(tx);
    };
    try {
      return await endedWith(action, tested, outcomeOf, whenUsedUp);
    } catch (error) {
      if (error instanceof Barred) return barred(error.by);
      throw error;
    }
  };

  /** The file stays as it is. A firm can come back, and a permission is for a person to give. */
  const barred = (by: Bar): Promise<Outcome | StepOutcome> => {
    if (by === 'firm_state') {
      return endedWith(acts.waiting, again(firmWaitSeconds), () => ({ outcome: 'again' }));
    }
    onDenied();
    return endedWith(acts.failed, givenUp, () => ({ outcome: 'denied' }));
  };

  return { stored, barred };
}
