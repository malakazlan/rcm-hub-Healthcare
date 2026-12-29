import { createSecretKey, randomBytes } from 'node:crypto';
import { believe, posted, type Judge, type Posted } from './events.ts';
import { checkedIdentifier, checkedMail } from './input.ts';
import {
  WrongCursor,
  type EndState,
  type Mail,
  type MailEvent,
  type MailPort,
  type NotNow,
  type SendAnswer,
  type StartTimer,
} from './port.ts';

const mostMails = 10_000;
const mostEvents = 10_000;

/** A mail as the last attempt gave it, and how many attempts were accepted. */
export interface ReceivedMail extends Mail {
  attempts: number;
}

export interface Simulator extends MailPort {
  /** What it accepted, the oldest first. */
  received: () => ReceivedMail[];
  /** While it is on, every call to the provider says `not_now`. */
  outage: (on: boolean) => void;
  /** Every answer comes so many milliseconds later. */
  slow: (ms: number) => void;
  /** This address is refused for good from now on. */
  refuse: (address: string) => void;
  /** Mail to this address is accepted from now on, and bounces. */
  bounce: (address: string) => void;
  /** A mail that waits is delivered. */
  deliver: (identifier: string) => void;
  /** A mail with this identifier stays accepted, and no event says more of it. */
  lose: (identifier: string) => void;
  /**
   * An event as a provider posts it, signed. A wrong one has a bad signature, is 6 minutes
   * old, or carries the identifier of the one that was made before it.
   */
  posted: (event: MailEvent, wrong?: 'signature' | 'old' | 'repeat') => Posted;
}

/** The port in memory, for tests and for showing the product. No mail leaves the machine. */
export function simulator(parts: {
  now: () => number;
  startTimer: StartTimer;
  seen: Judge['seen'];
}): Simulator {
  const { now, startTimer, seen } = parts;
  /** Made at every start: neither its events nor its cursors are those of another one. */
  const name = randomBytes(16).toString('hex');
  const signingKey = createSecretKey(randomBytes(32));
  const mails = new Map<string, ReceivedMail & { state: 'accepted' | EndState }>();
  let events: MailEvent[] = [];
  /** How many events there ever were. */
  let eventCount = 0;
  const refusing = new Set<string>();
  const bouncing = new Set<string>();
  const lost = new Set<string>();
  let isOut = false;
  let delay = 0;
  let lastEventId: string | undefined;

  /** What it does is done when it is asked; the answer comes when it is due. */
  async function answered<Answer>(work: () => Answer): Promise<Answer | NotNow> {
    const answer = isOut ? 'not_now' : work();
    if (delay > 0) {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      startTimer(() => {
        resolve(undefined);
      }, delay);
      await promise;
    }
    return answer;
  }

  function end(identifier: string, state: EndState): void {
    const mail = mails.get(identifier);
    if (mail?.state !== 'accepted') throw new Error('no mail of this identifier waits');
    if (lost.has(identifier)) return;
    mail.state = state;
    eventCount += 1;
    const eventId = `${name}-${String(eventCount)}`;
    events = [...events.slice(1 - mostEvents), { identifier, state, eventId, at: now() }];
  }

  function take(mail: Mail): SendAnswer {
    const { address, identifier } = mail;
    if (refusing.has(address)) return 'refused_for_good';
    const { attempts, state } = mails.get(identifier) ?? { attempts: 0, state: 'accepted' };
    // One that is there keeps its place.
    mails.set(identifier, { ...mail, attempts: attempts + 1, state });
    const [oldest = ''] = mails.keys();
    if (mails.size > mostMails) mails.delete(oldest);
    if (state === 'accepted' && bouncing.has(address)) end(identifier, 'bounced_for_good');
    return 'accepted';
  }

  /** How many events the reader of the cursor has had. */
  function countOf(cursor: string | undefined): number {
    if (cursor === undefined) return 0;
    const [of, count = ''] = cursor.split('.');
    // Written again, it is the same only if it is one that was given.
    if (cursor !== `${name}.${String(Number(count))}` || of !== name) throw new WrongCursor();
    if (Number(count) > eventCount) throw new WrongCursor();
    return Number(count);
  }

  return {
    async send(mail) {
      const checked = checkedMail(mail);
      return answered(() => take(checked));
    },
    verify: (rawBody, signatureHeader) =>
      believe(rawBody, signatureHeader, { signingKey, now, seen }),
    async stateOf(identifier) {
      const checked = checkedIdentifier(identifier);
      return answered(() => mails.get(checked)?.state ?? 'unknown');
    },
    eventsSince: (cursor) =>
      answered(() => {
        const unread = eventCount - countOf(cursor);
        return {
          events: events.slice(Math.max(events.length - unread, 0)).map((event) => ({ ...event })),
          cursor: `${name}.${String(eventCount)}`,
        };
      }),
    received: () =>
      [...mails.values()].map(({ address, subject, text, identifier, attempts }) => ({
        ...{ address, subject, text, identifier, attempts },
      })),
    outage(on) {
      isOut = on;
    },
    slow(ms) {
      delay = ms;
    },
    refuse(address) {
      refusing.add(address);
    },
    bounce(address) {
      bouncing.add(address);
    },
    deliver(identifier) {
      end(identifier, 'delivered');
    },
    lose(identifier) {
      lost.add(identifier);
    },
    posted(event, wrong) {
      const eventId = wrong === 'repeat' ? lastEventId : event.eventId;
      if (eventId === undefined) throw new Error('nothing was posted before');
      lastEventId = eventId;
      const at = wrong === 'old' ? now() - 6 * 60_000 : event.at;
      const key = wrong === 'signature' ? createSecretKey(randomBytes(32)) : signingKey;
      return posted({ ...event, eventId, at }, key);
    },
  };
}
