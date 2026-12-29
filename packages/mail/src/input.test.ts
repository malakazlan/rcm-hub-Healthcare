import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guarded } from './guard.ts';
import type { Mail } from './port.ts';
import { testClock } from './test-support/clock.ts';
import { identifier, mail, noon, standIn } from './test-support/samples.ts';

const letters = (count: number): string => 'a'.repeat(count);
const domain = '@example.invalid';

test('mail: an input outside the rules is refused before the provider is asked [SR-P5-06]', async () => {
  const port = standIn();
  const guard = guarded(port, testClock(noon));
  const refused: [what: string, wrong: Partial<Record<keyof Mail, unknown>>][] = [
    ['an address without an @', { address: 'person.example.invalid' }],
    ['an address with two', { address: `person@other${domain}` }],
    ['an address with nothing before it', { address: domain }],
    ['an address with nothing after it', { address: 'person@' }],
    ['an address of 255 characters', { address: letters(255 - domain.length) + domain }],
    ['an address with a line break', { address: `person${domain}\r\nBcc: other` }],
    ['an address with a blank', { address: `per son${domain}` }],
    ['no address', { address: undefined }],
    ['a subject of 201 characters', { subject: letters(201) }],
    ['a subject with a line break', { subject: 'Invented\r\nBcc: other' }],
    ['a subject with a line feed at its end', { subject: 'Invented\n' }],
    ['a subject with a line separator', { subject: 'Invented\u2028subject' }],
    ['a subject with a zero byte', { subject: 'Invented\0' }],
    ['no subject', { subject: undefined }],
    ['a text of 10,001 characters', { text: letters(10_001) }],
    ['no text', { text: undefined }],
    ['an identifier of 21 characters', { identifier: letters(21) }],
    ['an identifier of 65 characters', { identifier: letters(65) }],
    ['an identifier with a dot', { identifier: `${letters(22)}.` }],
    ['an identifier with a line feed at its end', { identifier: `${letters(22)}\n` }],
    ['no identifier', { identifier: undefined }],
  ];
  for (const [what, wrong] of refused) {
    await assert.rejects(guard.send({ ...mail(1), ...wrong } as Mail), TypeError, what);
  }
  for (const wrong of [letters(21), letters(65), `${letters(22)}.`, '']) {
    await assert.rejects(guard.stateOf(wrong), TypeError);
  }
  assert.deepEqual(port.calls, []);
});

test('mail: an input at the bounds of the rules goes through', async () => {
  const port = standIn();
  const guard = guarded(port, testClock(noon));
  const taken: Partial<Mail>[] = [
    { address: letters(254 - domain.length) + domain },
    { subject: letters(200) },
    { text: letters(10_000) },
    { text: 'one line\nand another' },
    { identifier: letters(22) },
    { identifier: `${letters(60)}Z9_-` },
  ];
  for (const more of taken) assert.equal(await guard.send(mail(1, more)), 'accepted');
  assert.equal(await guard.stateOf(letters(64)), 'unknown');
  assert.equal(port.calls.length, 7);
});

test('mail: the provider is given the address, the message and the identifier alone [SR-P5-06]', async () => {
  const port = standIn();
  const more = { ...mail(1), name: 'Marker', firm: 'Marker', kind: 'Marker' };
  await guarded(port, testClock(noon)).send(more);
  assert.deepEqual(port.calls, [
    [
      'send',
      {
        address: 'person1@example.invalid',
        subject: 'Invented subject 1',
        text: 'Invented text 1',
        identifier: identifier(1),
      },
    ],
  ]);
});
