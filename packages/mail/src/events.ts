import { createHmac, timingSafeEqual, type KeyObject } from 'node:crypto';
import { isIdentifier } from './input.ts';
import type { Doubt, EndState, MailEvent, Verdict } from './port.ts';

/** How far the time of an event may be from the clock, either side. */
const freshFor = 5 * 60_000;
const longestBody = 65_536;
/** The bytes of the hash: a shorter key can be guessed more easily than the hash itself. */
const shortestKey = 32;

const endStates: readonly unknown[] = ['delivered', 'bounced_for_good', 'failed'];
const isEndState = (value: unknown): value is EndState => endStates.includes(value);

const headerForm = /^at=([1-9][0-9]{12}),id=([A-Za-z0-9_-]{1,64}),signature=([0-9a-f]{0,128})$/;

export interface Posted {
  rawBody: Uint8Array;
  signatureHeader: string;
}

export interface Judge {
  /** The provider's, a secret key. */
  signingKey: KeyObject;
  now: () => number;
  /** Keeps the identifier of an event, and says whether it was kept before. */
  seen: (eventId: string) => Promise<'new' | 'repeat'>;
}

/** Of the text `at.eventId.rawBody`; neither of the first two can hold a dot. */
const signatureOf = (key: KeyObject, at: string, eventId: string, rawBody: Uint8Array): Buffer =>
  Buffer.from(
    createHmac('sha256', key).update(`${at}.${eventId}.`).update(rawBody).digest('hex'),
    'latin1',
  );

export function posted({ identifier, state, eventId, at }: MailEvent, key: KeyObject): Posted {
  const rawBody = Buffer.from(JSON.stringify({ identifier, state }));
  const signature = signatureOf(key, String(at), eventId, rawBody).toString('latin1');
  return { rawBody, signatureHeader: `at=${String(at)},id=${eventId},signature=${signature}` };
}

function read(rawBody: Uint8Array): Pick<MailEvent, 'identifier' | 'state'> | undefined {
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(rawBody).toString('utf8'));
  } catch {
    return undefined;
  }
  const { identifier, state } = (body ?? {}) as Record<string, unknown>;
  return isIdentifier(identifier) && isEndState(state) ? { identifier, state } : undefined;
}

const doubt = (reason: Doubt): Verdict => ({ answer: 'not_believed', reason });

/**
 * Whether what was posted to us is an event of the provider (SR-P5-13). The body is read only
 * once its signature holds, and the store is asked last, so that nothing but a good event is
 * kept there.
 */
export async function believe(
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
  { signingKey, now, seen }: Judge,
): Promise<Verdict> {
  if (signingKey.type !== 'secret' || (signingKey.symmetricKeySize ?? 0) < shortestKey) {
    throw new TypeError('not a signing key of 32 bytes or more');
  }
  const header = headerForm.exec(signatureHeader ?? '');
  if (header === null || rawBody.length === 0 || rawBody.length > longestBody) return doubt('form');
  const [, time = '', eventId = '', signature = ''] = header;
  const given = Buffer.from(signature, 'latin1');
  const right = signatureOf(signingKey, time, eventId, rawBody);
  if (given.length !== right.length || !timingSafeEqual(given, right)) return doubt('signature');
  const at = Number(time);
  // Asked this way round, a clock that is no number believes nothing.
  if (!(Math.abs(now() - at) <= freshFor)) return doubt('time');
  const said = read(rawBody);
  if (said === undefined) return doubt('form');
  if ((await seen(eventId)) !== 'new') return doubt('repeat');
  return { answer: 'believed', event: { ...said, eventId, at } };
}
