import assert from 'node:assert/strict';
import { createSecretKey, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { believe, guarded, nextAttempt, simulator, type Mail, type MailPort } from './index.ts';
import { testClock, type TestClock } from './test-support/clock.ts';
import { hour, identifier, mail, minute, noon, second } from './test-support/samples.ts';

const seen = () => Promise.resolve('new' as const);

/** Tries a mail until it is accepted, as a sender will, and keeps when each attempt was. */
async function sendUntilTaken(port: MailPort, clock: TestClock, given: Mail): Promise<number[]> {
  const queuedAt = clock.now();
  const tried: number[] = [];
  for (;;) {
    tried.push(clock.now());
    if ((await port.send(given)) === 'accepted') return tried;
    const attemptedAt = clock.now();
    const plan = { queuedAt, attemptedAt, attempts: tried.length, random: 0 };
    const next = nextAttempt(plan);
    if (next === 'over') return tried;
    await clock.pass(next - attemptedAt);
  }
}

test('mail: a sender that is killed after the acceptance leaves one mail with two attempts [FR-P5-026]', async () => {
  const clock = testClock(noon);
  const provider = simulator({ ...clock, seen });
  const port = guarded(provider, clock);
  const queue = [{ mail: mail(1), attempts: 0 }];
  /** The mail leaves the queue only once its acceptance was written down. */
  const sender = async (isKilled: boolean): Promise<void> => {
    const [first] = queue;
    assert.ok(first);
    first.attempts += 1;
    const answer = await port.send(first.mail);
    if (isKilled) return;
    assert.equal(answer, 'accepted');
    queue.shift();
  };
  await sender(true);
  await sender(false);
  assert.deepEqual(queue, []);
  assert.deepEqual(provider.received(), [{ ...mail(1), attempts: 2 }]);
});

test('mail: an answer that comes too late gives a second attempt of the same mail [FR-P5-026]', async () => {
  const clock = testClock(noon);
  const provider = simulator({ ...clock, seen });
  const port = guarded(provider, clock);
  provider.slow(11 * second);
  const sent = port.send(mail(1));
  await clock.pass(10 * second);
  assert.equal(await sent, 'not_now');
  await clock.pass(minute);
  provider.slow(0);
  assert.equal(await port.send(mail(1)), 'accepted');
  assert.deepEqual(provider.received(), [{ ...mail(1), attempts: 2 }]);
});

test('mail: an outage of 2 hours delays a mail, which is accepted once afterwards [FR-P5-025]', async () => {
  const clock = testClock(noon);
  const provider = simulator({ ...clock, seen });
  provider.outage(true);
  const stop = clock.startTimer(() => {
    provider.outage(false);
  }, 2 * hour);
  const tried = await sendUntilTaken(guarded(provider, clock), clock, mail(1));
  stop();
  assert.deepEqual(
    tried.map((at) => (at - noon) / second),
    // The waits are 60, 120, 240, 480, 960, 1,920 and 3,840 seconds.
    [0, 60, 180, 420, 900, 1860, 3780, 7620],
  );
  assert.deepEqual(provider.received(), [{ ...mail(1), attempts: 1 }]);
  assert.equal(clock.waiting(), 0);
});

test('mail: an outage of 25 hours ends the attempts within 24 [FR-P5-025]', async () => {
  const clock = testClock(noon);
  const provider = simulator({ ...clock, seen });
  provider.outage(true);
  const tried = await sendUntilTaken(guarded(provider, clock), clock, mail(1));
  // Eight attempts up to 7,620 seconds, then every 7,200 while below 86,400: ten more.
  assert.equal(tried.length, 18);
  assert.equal(tried.at(-1), noon + 79_620 * second);
  assert.deepEqual(provider.received(), []);
});

test('mail: no error of the package repeats an address, a subject or a text [SR-P5-09]', async () => {
  const clock = testClock(noon);
  const provider = simulator({ ...clock, seen });
  const leaky = (): Promise<never> => Promise.reject(new Error('Marker'));
  const broken: MailPort = { ...provider, send: leaky, stateOf: leaky, eventsSince: leaky };
  const marked = mail(1, {
    address: 'Marker@example.invalid',
    subject: 'Marker',
    text: 'Marker',
    identifier: 'Marker-0000000000000000',
  });
  const plan = { queuedAt: noon, attemptedAt: noon, attempts: 1, random: 0 };
  const [event] = await (async () => {
    provider.bounce(marked.address);
    await provider.send(marked);
    const read = await provider.eventsSince(undefined);
    return read === 'not_now' ? [] : read.events;
  })();
  assert.ok(event);
  const signingKey = createSecretKey(randomBytes(8));
  const errors: [what: string, act: () => unknown][] = [
    ['address', () => provider.send({ ...marked, address: 'Marker' })],
    ['subject', () => provider.send({ ...marked, subject: 'Marker\n' })],
    ['text', () => provider.send({ ...marked, text: 'Marker'.repeat(2000) })],
    ['identifier', () => provider.send({ ...marked, identifier: 'Marker' })],
    ['state', () => provider.stateOf('Marker')],
    ['cursor', () => provider.eventsSince('Marker')],
    ['guarded cursor', () => guarded(provider, clock).eventsSince('Marker')],
    ['guarded address', () => guarded(provider, clock).send({ ...marked, address: 'Marker' })],
    [
      'delivery',
      () => {
        provider.deliver(marked.identifier);
      },
    ],
    ['repeat', () => provider.posted(event, 'repeat')],
    ['key', () => believe(Buffer.from('Marker'), 'Marker', { ...clock, seen, signingKey })],
    ['plan', () => nextAttempt({ ...plan, attempts: -1 })],
    ['plan in time', () => nextAttempt({ ...plan, attemptedAt: 0 })],
  ];
  for (const [what, act] of errors) {
    const error = await Promise.resolve()
      .then(act)
      .then(
        () => assert.fail(`${what}: no error`),
        (reason: unknown) => reason,
      );
    assert.ok(error instanceof Error, what);
    assert.doesNotMatch(
      `${String(error)} ${String(error.stack)} ${JSON.stringify(error)}`,
      /Marker/,
    );
    assert.equal(error.cause, undefined, what);
  }
  // The words of a provider's own library may hold anything: they do not come out either.
  const guard = guarded(broken, clock);
  assert.equal(await guard.send(marked), 'not_now');
  assert.equal(await guard.stateOf(identifier(1)), 'not_now');
  assert.equal(await guard.eventsSince(undefined), 'not_now');
});
