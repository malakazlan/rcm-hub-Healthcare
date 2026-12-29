/** What goes to a provider, and nothing else: no name, no firm, no kind (SR-P5-06). */
export interface Mail {
  address: string;
  subject: string;
  text: string;
  /** The caller's own, and the same at every attempt to send this mail. */
  identifier: string;
}

/** The provider did not take the call: try again later. */
export type NotNow = 'not_now';

/** `refused_for_good` says that this address or this mail will never be taken. */
export type SendAnswer = 'accepted' | 'refused_for_good' | NotNow;

export type EndState = 'delivered' | 'bounced_for_good' | 'failed';
export type MailState = 'unknown' | 'accepted' | EndState;

/** What a provider says of one mail. A signal only: `stateOf` says what holds. */
export interface MailEvent {
  /** Of the mail. */
  identifier: string;
  state: EndState;
  eventId: string;
  /** In milliseconds since 1970, by the provider's clock. */
  at: number;
}

export type Doubt = 'form' | 'signature' | 'time' | 'repeat';
export type Verdict =
  { answer: 'believed'; event: MailEvent } | { answer: 'not_believed'; reason: Doubt };

export interface MailEvents {
  events: MailEvent[];
  /** Where the next read goes on. */
  cursor: string;
}

/**
 * The way to a provider of mail. Record 023 names two calls, `send` and `verify`; its own
 * text needs the other two, since an event is only a signal and one can be lost.
 */
export interface MailPort {
  send: (mail: Mail) => Promise<SendAnswer>;
  /** Asks no provider: it judges what was posted to us, from its bytes and its header. */
  verify: (rawBody: Uint8Array, signatureHeader: string | undefined) => Promise<Verdict>;
  stateOf: (identifier: string) => Promise<MailState | NotNow>;
  /** All there are, with `undefined`. Rejects with a `WrongCursor` for one it did not give. */
  eventsSince: (cursor: string | undefined) => Promise<MailEvents | NotNow>;
}

export class WrongCursor extends TypeError {
  override readonly name = 'WrongCursor';

  constructor() {
    super('the cursor is not one that this provider gave');
  }
}

/** Runs the work once after so many milliseconds, unless the function it gives is called first. */
export type StartTimer = (work: () => void, ms: number) => () => void;
