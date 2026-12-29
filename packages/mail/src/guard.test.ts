import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guarded } from './guard.ts';
import { WrongCursor, type MailPort, type SendAnswer } from './port.ts';
import { testClock } from './test-support/clock.ts';
import { hour, identifier, mail, minute, noon, second, standIn } from './test-support/samples.ts';

/** A guard around a provider that gives the answer that is set, or throws. */
function guardedSend() {
  const clock = testClock(noon);
  const says: { answer: SendAnswer | Error } = { answer: 'accepted' };
  const port = standIn({
    send: () =>
      says.answer instanceof Error ? Promise.reject(says.answer) : Promise.resolve(says.answer),
  });
  const guard = guarded(port, clock);
  const send = (answer: SendAnswer | Error): Promise<SendAnswer> => {
    says.answer = answer;
    return guard.send(mail(1));
  };
  const times = async (count: number, answer: SendAnswer | Error): Promise<void> => {
    for (let at = 0; at < count; at += 1) await send(answer);
  };
  return { clock, port, guard, send, times };
}

test('mail: a call that has no answer in 10 seconds is given up, and its late answer dropped', async () => {
  const clock = testClock(noon);
  const { promise, resolve } = Promise.withResolvers<SendAnswer>();
  const port = standIn({ send: () => promise });
  const answers: SendAnswer[] = [];
  const sent = guarded(port, clock)
    .send(mail(1))
    .then((answer) => answers.push(answer));
  await clock.pass(10 * second - 1);
  assert.deepEqual(answers, []);
  assert.equal(clock.waiting(), 1);
  await clock.pass(1);
  assert.deepEqual(answers, ['not_now']);
  resolve('accepted');
  await sent;
  await clock.pass(second);
  assert.deepEqual(answers, ['not_now']);
  assert.equal(clock.waiting(), 0);
});

test('mail: a late failure of a call that was given up harms nothing', async () => {
  const clock = testClock(noon);
  const { promise, reject } = Promise.withResolvers<SendAnswer>();
  const sent = guarded(standIn({ send: () => promise }), clock).send(mail(1));
  await clock.pass(10 * second);
  assert.equal(await sent, 'not_now');
  // Left without a handler, it would end the process of the test.
  reject(new Error('late'));
  await clock.pass(second);
});

test('mail: the 10th failure within 5 minutes stops the calls, the 9th does not', async () => {
  const { port, send, times } = guardedSend();
  await times(5, 'not_now');
  await times(4, new Error('no way there'));
  assert.equal(await send('accepted'), 'accepted');
  assert.equal(port.calls.length, 10);
  assert.equal(await send('not_now'), 'not_now');
  assert.equal(await send('accepted'), 'not_now');
  assert.equal(port.calls.length, 11);
});

test('mail: a provider that throws at once, without a promise, is a failure too', async () => {
  const clock = testClock(noon);
  const port = standIn({
    send() {
      throw new Error('no way there');
    },
  });
  assert.equal(await guarded(port, clock).send(mail(1)), 'not_now');
  assert.equal(clock.waiting(), 0);
});

test('mail: every call but a verdict counts, and every one is stopped', async () => {
  const clock = testClock(noon);
  const port = standIn({
    send: () => Promise.resolve('not_now'),
    stateOf: () => Promise.resolve('not_now'),
    eventsSince: () => Promise.resolve('not_now'),
  });
  const guard = guarded(port, clock);
  for (let at = 0; at < 3; at += 1) {
    await guard.send(mail(1));
    await guard.stateOf(identifier(1));
    await guard.eventsSince(undefined);
  }
  await guard.send(mail(1));
  assert.equal(port.calls.length, 10);
  assert.equal(await guard.send(mail(1)), 'not_now');
  assert.equal(await guard.stateOf(identifier(1)), 'not_now');
  assert.equal(await guard.eventsSince(undefined), 'not_now');
  assert.equal(port.calls.length, 10);
  // A verdict asks no provider.
  assert.equal((await guard.verify(Buffer.from('a'), 'b')).answer, 'not_believed');
});

test('mail: failures older than 5 minutes do not count', async () => {
  for (const [away, isStopped] of [
    [5 * minute, true],
    [5 * minute + 1, false],
  ] as const) {
    const { clock, send, times } = guardedSend();
    await times(9, 'not_now');
    await clock.pass(away);
    await send('not_now');
    assert.equal(await send('accepted'), isStopped ? 'not_now' : 'accepted', String(away));
  }
});

test('mail: after 60 seconds one call goes through, and its answer opens the way', async () => {
  const { clock, port, guard, send, times } = guardedSend();
  await times(10, 'not_now');
  await clock.pass(minute - 1);
  assert.equal(await send('accepted'), 'not_now');
  assert.equal(port.calls.length, 10);
  await clock.pass(1);
  const [tried, beside] = await Promise.all([send('accepted'), guard.stateOf(identifier(1))]);
  assert.deepEqual([tried, beside], ['accepted', 'not_now']);
  assert.equal(port.calls.length, 11);
  // The failures from before are forgotten.
  await times(9, 'not_now');
  assert.equal(await send('accepted'), 'accepted');
});

test('mail: a trial that fails stops the calls for 60 seconds more', async () => {
  const { clock, port, send, times } = guardedSend();
  await times(10, 'not_now');
  await clock.pass(minute);
  await send(new Error('no way there'));
  assert.equal(port.calls.length, 11);
  await clock.pass(minute - 1);
  assert.equal(await send('accepted'), 'not_now');
  await clock.pass(1);
  assert.equal(await send('refused_for_good'), 'refused_for_good');
  assert.equal(await send('accepted'), 'accepted');
});

test('mail: what fails after the calls were stopped does not stop them for longer', async () => {
  const clock = testClock(noon);
  const says = { answer: 'not_now' as SendAnswer };
  const port = standIn({
    send: ({ identifier: of }) =>
      of === identifier(2) ? new Promise(() => undefined) : Promise.resolve(says.answer),
  });
  const guard = guarded(port, clock);
  const slow = guard.send(mail(2));
  for (let at = 0; at < 10; at += 1) await guard.send(mail(1));
  await clock.pass(10 * second);
  assert.equal(await slow, 'not_now');
  await clock.pass(50 * second);
  says.answer = 'accepted';
  assert.equal(await guard.send(mail(1)), 'accepted');
});

test('mail: a mail that is refused for good is an answer, not a failure', async () => {
  const { port, times, send } = guardedSend();
  await times(30, 'refused_for_good');
  assert.equal(await send('accepted'), 'accepted');
  assert.equal(port.calls.length, 31);
});

test('mail: a clock that goes back holds the calls no longer than 60 seconds from then', async () => {
  const { clock, send, times } = guardedSend();
  await times(10, 'not_now');
  clock.setTo(noon - hour);
  assert.equal(await send('accepted'), 'not_now');
  await clock.pass(minute);
  assert.equal(await send('accepted'), 'accepted');
});

test('mail: failures from before the clock went back count for 5 minutes and no longer', async () => {
  const { clock, send, times } = guardedSend();
  await times(8, 'not_now');
  clock.setTo(noon - hour);
  await send('not_now');
  await clock.pass(5 * minute + 1);
  await times(9, 'not_now');
  assert.equal(await send('accepted'), 'accepted');
});

test('mail: a wrong cursor is told to the caller, and is no failure', async () => {
  const eventsSince: MailPort['eventsSince'] = () => Promise.reject(new WrongCursor());
  const clock = testClock(noon);
  const guard = guarded(standIn({ eventsSince }), clock);
  for (let at = 0; at < 11; at += 1) await assert.rejects(guard.eventsSince('b'), WrongCursor);
  assert.equal(await guard.send(mail(1)), 'accepted');
  assert.equal(clock.waiting(), 0);
});

test('mail: a guard that waits for no answer has no timer', async () => {
  const { clock, send, times } = guardedSend();
  assert.equal(clock.waiting(), 0);
  await send('accepted');
  await send('refused_for_good');
  await times(12, new Error('no way there'));
  assert.equal(clock.waiting(), 0);
});
