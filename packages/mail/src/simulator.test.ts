import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MailEvent, MailEvents, MailPort } from './port.ts';
import { simulator, type Simulator } from './simulator.ts';
import { testClock, type TestClock } from './test-support/clock.ts';
import { identifier, mail, minute, noon, second, standIn } from './test-support/samples.ts';

function simulated(): { clock: TestClock; provider: Simulator } {
  const clock = testClock(noon);
  const seen = new Set<string>();
  const provider = simulator({
    ...clock,
    seen(eventId) {
      const answer = seen.has(eventId) ? 'repeat' : 'new';
      seen.add(eventId);
      return Promise.resolve(answer);
    },
  });
  return { clock, provider };
}

async function read(provider: MailPort, cursor?: string): Promise<MailEvents> {
  const answer = await provider.eventsSince(cursor);
  assert.ok(answer !== 'not_now');
  return answer;
}
const said = ({ events }: MailEvents): unknown[] =>
  events.map(({ identifier: of, state }) => [of, state]);

test('mail: the simulator and another provider are the same port to a sender', async () => {
  const sender = async (port: MailPort): Promise<unknown[]> => {
    const sent = await port.send(mail(1));
    const { answer } = await port.verify(Buffer.from('a'), undefined);
    return [sent, answer, await port.stateOf(identifier(2)), (await read(port)).events];
  };
  const expected = ['accepted', 'not_believed', 'unknown', []];
  assert.deepEqual(await sender(simulated().provider), expected);
  assert.deepEqual(await sender(standIn()), expected);
});

test('mail: the simulator keeps what it accepted, for a reader', async () => {
  const { provider } = simulated();
  assert.deepEqual(provider.received(), []);
  assert.equal(await provider.send(mail(1)), 'accepted');
  assert.equal(await provider.send(mail(2)), 'accepted');
  assert.deepEqual(provider.received(), [
    { ...mail(1), attempts: 1 },
    { ...mail(2), attempts: 1 },
  ]);
  assert.equal(await provider.stateOf(identifier(1)), 'accepted');
  assert.equal(await provider.stateOf(identifier(3)), 'unknown');
  // What a reader does to a copy stays there.
  for (const each of provider.received()) each.text = 'changed';
  assert.equal(provider.received()[0]?.text, 'Invented text 1');
});

test('mail: one identifier sent twice is kept once, counted twice, with the text of the last [FR-P5-026] [FR-P5-047]', async () => {
  const { provider } = simulated();
  await provider.send(mail(1, { text: 'Invented link 1' }));
  await provider.send(mail(2));
  await provider.send(mail(1, { text: 'Invented link 2' }));
  assert.deepEqual(provider.received(), [
    { ...mail(1), text: 'Invented link 2', attempts: 2 },
    { ...mail(2), attempts: 1 },
  ]);
});

test('mail: the simulator holds 10,000 mails and drops the oldest first', async () => {
  const { provider } = simulated();
  for (let number = 1; number <= 10_000; number += 1) await provider.send(mail(number));
  assert.equal(provider.received().length, 10_000);
  assert.equal(provider.received()[0]?.identifier, identifier(1));
  await provider.send(mail(10_001));
  assert.equal(provider.received().length, 10_000);
  assert.equal(provider.received()[0]?.identifier, identifier(2));
  assert.equal(provider.received().at(-1)?.identifier, identifier(10_001));
  assert.equal(await provider.stateOf(identifier(1)), 'unknown');
});

test('mail: the simulator holds 10,000 events and drops the oldest first', async () => {
  const { provider } = simulated();
  const start = await read(provider);
  provider.bounce('person@example.invalid');
  for (let number = 1; number <= 10_002; number += 1) {
    await provider.send(mail(number, { address: 'person@example.invalid' }));
  }
  const all = await read(provider, start.cursor);
  assert.equal(all.events.length, 10_000);
  assert.equal(all.events[0]?.identifier, identifier(3));
  assert.equal(all.events.at(-1)?.identifier, identifier(10_002));
  await provider.send(mail(10_003, { address: 'person@example.invalid' }));
  assert.deepEqual(said(await read(provider, all.cursor)), [
    [identifier(10_003), 'bounced_for_good'],
  ]);
});

test('mail: an outage of the simulator answers every call with not now', async () => {
  const { provider } = simulated();
  await provider.send(mail(1));
  provider.outage(true);
  assert.equal(await provider.send(mail(2)), 'not_now');
  assert.equal(await provider.stateOf(identifier(1)), 'not_now');
  assert.equal(await provider.eventsSince(undefined), 'not_now');
  provider.outage(false);
  assert.equal(await provider.stateOf(identifier(1)), 'accepted');
  assert.equal(provider.received().length, 1);
});

test('mail: a slow simulator answers after its time, and leaves no timer', async () => {
  const { clock, provider } = simulated();
  provider.slow(3 * second);
  const answers: unknown[] = [];
  const all = Promise.all([
    provider.send(mail(1)).then((answer) => answers.push(answer)),
    provider.stateOf(identifier(2)).then((answer) => answers.push(answer)),
    provider.eventsSince(undefined).then(() => answers.push('events')),
  ]);
  await clock.pass(3 * second - 1);
  assert.deepEqual(answers, []);
  // It has the mail before it says so, as a provider may.
  assert.equal(provider.received().length, 1);
  await clock.pass(1);
  await all;
  assert.deepEqual(answers, ['accepted', 'unknown', 'events']);
  assert.equal(clock.waiting(), 0);
  provider.slow(0);
  assert.equal(await provider.send(mail(2)), 'accepted');
});

test('mail: the simulator refuses for good the address it was told to', async () => {
  const { provider } = simulated();
  provider.refuse('person1@example.invalid');
  assert.equal(await provider.send(mail(1)), 'refused_for_good');
  assert.equal(await provider.send(mail(2)), 'accepted');
  assert.deepEqual(provider.received(), [{ ...mail(2), attempts: 1 }]);
  assert.equal(await provider.stateOf(identifier(1)), 'unknown');
});

test('mail: the simulator accepts a mail to an address that bounces, and says so once', async () => {
  const { provider } = simulated();
  provider.bounce('person1@example.invalid');
  assert.equal(await provider.send(mail(1)), 'accepted');
  assert.equal(await provider.send(mail(1)), 'accepted');
  assert.equal(await provider.send(mail(2)), 'accepted');
  assert.equal(await provider.stateOf(identifier(1)), 'bounced_for_good');
  assert.deepEqual(said(await read(provider)), [[identifier(1), 'bounced_for_good']]);
});

test('mail: the simulator delivers a mail that waits, once, and no other', async () => {
  const { provider } = simulated();
  await provider.send(mail(1));
  assert.deepEqual((await read(provider)).events, []);
  provider.deliver(identifier(1));
  assert.equal(await provider.stateOf(identifier(1)), 'delivered');
  const { events } = await read(provider);
  assert.deepEqual(events, [
    { identifier: identifier(1), state: 'delivered', eventId: events[0]?.eventId, at: noon },
  ]);
  for (const number of [1, 2]) {
    assert.throws(() => {
      provider.deliver(identifier(number));
    }, /no mail of this identifier waits/);
  }
  // Sent once more, it stays what it was.
  await provider.send(mail(1));
  assert.equal(await provider.stateOf(identifier(1)), 'delivered');
});

test('mail: the simulator says nothing more of a mail that it lost', async () => {
  const { provider } = simulated();
  await provider.send(mail(1));
  provider.lose(identifier(1));
  provider.deliver(identifier(1));
  // Told before the mail is there, it holds for the bounce of the sending too.
  provider.lose(identifier(2));
  provider.bounce('person2@example.invalid');
  assert.equal(await provider.send(mail(2)), 'accepted');
  for (const number of [1, 2]) {
    assert.equal(await provider.stateOf(identifier(number)), 'accepted');
  }
  assert.deepEqual((await read(provider)).events, []);
});

test('mail: events are read on from a cursor, and one of another simulator is refused', async () => {
  const { provider } = simulated();
  for (const number of [1, 2, 3]) await provider.send(mail(number));
  provider.deliver(identifier(1));
  provider.deliver(identifier(2));
  const first = await read(provider);
  assert.deepEqual(said(first), [
    [identifier(1), 'delivered'],
    [identifier(2), 'delivered'],
  ]);
  assert.deepEqual(await read(provider, first.cursor), { events: [], cursor: first.cursor });
  provider.deliver(identifier(3));
  assert.deepEqual(said(await read(provider, first.cursor)), [[identifier(3), 'delivered']]);
  const other = simulated().provider;
  const wrong = [
    (await read(other)).cursor,
    '',
    'a',
    first.cursor.replace(/\d+$/, '9'),
    first.cursor.replace(/\d+$/, '-1'),
    first.cursor.replace(/\d+$/, '0.5'),
    first.cursor.replace(/\d+$/, 'NaN'),
    first.cursor.replace(/\d+$/, '01'),
    first.cursor.replace(/\d+$/, ''),
  ];
  for (const cursor of wrong) {
    await assert.rejects(provider.eventsSince(cursor), { name: 'WrongCursor' }, cursor);
    await assert.rejects(provider.eventsSince(cursor), TypeError, cursor);
  }
});

test('mail: the events of the simulator are believed, and its wrong ones are not [SR-P5-13]', async () => {
  const { clock, provider } = simulated();
  for (const number of [1, 2, 3, 4]) {
    await provider.send(mail(number));
    provider.deliver(identifier(number));
  }
  const [one, two, three, four] = (await read(provider)).events as [
    MailEvent,
    MailEvent,
    MailEvent,
    MailEvent,
  ];
  const verdictOf = (event: MailEvent, wrong?: 'signature' | 'old' | 'repeat') => {
    const { rawBody, signatureHeader } = provider.posted(event, wrong);
    return provider.verify(rawBody, signatureHeader);
  };
  const doubt = (reason: string): unknown => ({ answer: 'not_believed', reason });
  assert.throws(() => provider.posted(one, 'repeat'), /nothing was posted before/);
  assert.deepEqual(await verdictOf(one), { answer: 'believed', event: one });
  assert.deepEqual(await verdictOf(one), doubt('repeat'));
  assert.deepEqual(await verdictOf(two, 'repeat'), doubt('repeat'));
  assert.deepEqual(await verdictOf(two, 'signature'), doubt('signature'));
  assert.deepEqual(await verdictOf(two, 'old'), doubt('time'));
  assert.deepEqual(await verdictOf(two), { answer: 'believed', event: two });
  // One that is really old is refused as well: the read of the events makes it good.
  await clock.pass(6 * minute);
  assert.deepEqual(await verdictOf(three), doubt('time'));
  // The key is of this simulator alone.
  const { rawBody, signatureHeader } = simulated().provider.posted({ ...four, at: clock.now() });
  assert.deepEqual(await provider.verify(rawBody, signatureHeader), doubt('signature'));
});

test('mail: the simulator holds to the rules of the input itself', async () => {
  const { provider } = simulated();
  await assert.rejects(provider.send(mail(1, { subject: 'Invented\nBcc: other' })), TypeError);
  await assert.rejects(provider.stateOf('mail.1'), TypeError);
  assert.deepEqual(provider.received(), []);
});
