import type { Mail, MailPort } from '../port.ts';

/** 2027-01-15T12:00:00Z */
export const noon = 1_800_014_400_000;
export const second = 1000;
export const minute = 60 * second;
export const hour = 60 * minute;

/** An identifier of 24 characters that ends with the number. */
export const identifier = (number: number): string => `mail-${String(number).padStart(19, '0')}`;

export const mail = (number: number, more: Partial<Mail> = {}): Mail => ({
  address: `person${String(number)}@example.invalid`,
  subject: `Invented subject ${String(number)}`,
  text: `Invented text ${String(number)}`,
  identifier: identifier(number),
  ...more,
});

/** A second provider, with nothing of the simulator: it answers what it is told, and keeps each call. */
export function standIn(answers: Partial<MailPort> = {}): MailPort & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  const port: MailPort = {
    send: () => Promise.resolve('accepted'),
    verify: () => Promise.resolve({ answer: 'not_believed', reason: 'form' }),
    stateOf: () => Promise.resolve('unknown'),
    eventsSince: () => Promise.resolve({ events: [], cursor: 'a' }),
    ...answers,
  };
  return {
    calls,
    send(given) {
      calls.push(['send', given]);
      return port.send(given);
    },
    verify(rawBody, header) {
      calls.push(['verify', rawBody, header]);
      return port.verify(rawBody, header);
    },
    stateOf(given) {
      calls.push(['stateOf', given]);
      return port.stateOf(given);
    },
    eventsSince(cursor) {
      calls.push(['eventsSince', cursor]);
      return port.eventsSince(cursor);
    },
  };
}
