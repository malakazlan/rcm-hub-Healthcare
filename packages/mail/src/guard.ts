import { checkedIdentifier, checkedMail } from './input.ts';
import { WrongCursor, type MailPort, type NotNow, type StartTimer } from './port.ts';

const callLimit = 10_000;
/** So many failures within so long stop the calls for so long. */
const mostFailures = 10;
const countedFor = 5 * 60_000;
const stoppedFor = 60_000;

/**
 * The port with its input checked, a limit of time for each call, and a stop after a row of
 * failures, so that a provider that is down is left alone. A call that fails says `not_now`,
 * whatever the provider's own library threw: such an error may hold an address.
 */
export function guarded(
  port: MailPort,
  { now, startTimer }: { now: () => number; startTimer: StartTimer },
): MailPort {
  /** When the last failures were, the oldest first. */
  let failures: number[] = [];
  let stoppedAt: number | undefined;
  /** While the calls are stopped: whether the one that tries the way runs. */
  let isTrying = false;

  function mayCall(): boolean {
    if (stoppedAt === undefined) return true;
    // A clock that went back would hold the calls until it is there again.
    stoppedAt = Math.min(stoppedAt, now());
    if (isTrying || now() - stoppedAt < stoppedFor) return false;
    isTrying = true;
    return true;
  }

  function noteFailure(): void {
    const at = now();
    failures = [
      ...failures.map((each) => Math.min(each, at)).filter((each) => at - each <= countedFor),
      at,
    ];
    if (failures.length >= mostFailures) stoppedAt = at;
  }

  /** `isTrial` is of the call; one that began before the stop changes nothing after it. */
  function note(hasAnswer: boolean, isTrial: boolean): void {
    if (isTrial) {
      isTrying = false;
      failures = [];
      stoppedAt = hasAnswer ? undefined : now();
    } else if (!hasAnswer && stoppedAt === undefined) noteFailure();
  }

  async function call<Answer>(ask: () => Promise<Answer | NotNow>): Promise<Answer | NotNow> {
    if (!mayCall()) return 'not_now';
    const isTrial = isTrying;
    const late = Promise.withResolvers<NotNow>();
    const stopTimer = startTimer(() => {
      late.resolve('not_now');
    }, callLimit);
    let hasAnswer = false;
    try {
      const answer = await Promise.race([ask(), late.promise]);
      hasAnswer = answer !== 'not_now';
      return answer;
    } catch (error) {
      if (!(error instanceof WrongCursor)) return 'not_now';
      // The caller's mistake, which another try does not mend.
      hasAnswer = true;
      throw error;
    } finally {
      stopTimer();
      note(hasAnswer, isTrial);
    }
  }

  return {
    async send(mail) {
      const checked = checkedMail(mail);
      return call(() => port.send(checked));
    },
    // It asks no provider, so an outage does not keep us from judging an event.
    verify: (rawBody, signatureHeader) => port.verify(rawBody, signatureHeader),
    async stateOf(identifier) {
      const checked = checkedIdentifier(identifier);
      return call(() => port.stateOf(checked));
    },
    eventsSince: (cursor) => call(() => port.eventsSince(cursor)),
  };
}
