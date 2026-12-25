import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { people } from '@rcm/synthetic';
import { runServer } from './test-support/run-server.ts';

const scan = join(import.meta.dirname, '../../../tools/scan/main.ts');
const secret = ['gh', 'p_', 'a1B2'.repeat(9)].join('');

test('telemetry: a run of the server with seeded people logs none of them [NFR-SEC-09]', async (t) => {
  const seeded = people(9, 3);
  const values = seeded.flatMap((person) => Object.values(person) as string[]);
  const found = (text: string): string =>
    spawnSync(process.execPath, [scan, ...values], { input: text, encoding: 'utf8' }).stdout;

  const server = await runServer(t);
  const statuses: number[] = [];
  let answers = '';
  for (const person of seeded) {
    const query = new URLSearchParams({ ...person, secret }).toString();
    const headers = {
      'content-type': 'application/json',
      'x-person': JSON.stringify(person),
      'request-id': person.memberNumber,
      authorization: `Bearer ${secret}`,
    };
    const body = JSON.stringify({ person, secret });
    const member = person.memberNumber;
    for (const [method, address, sent] of [
      ['GET', `/healthz?${query}`, undefined],
      ['POST', `/healthz?${query}`, body],
      ['POST', `/${member}/${person.familyName}?${query}`, body],
      ['GET', `/%zz${member}`, undefined],
      ['POST', `/people/${member}?${query}`, body],
      ['POST', `/people/${member}?${query}`, `${body}}`],
    ] as const) {
      const response = await fetch(`${server.address}${address}`, {
        method,
        headers,
        ...(sent === undefined ? {} : { body: sent }),
      });
      statuses.push(response.status);
      answers += `${await response.text()}\n`;
    }
  }
  const { output } = await server.stop();

  // The run did what it was meant to do: each kind of answer was given and logged.
  assert.deepEqual(statuses.slice(0, 6), [200, 404, 404, 404, 500, 400]);
  const lines = output.trimEnd().split('\n');
  const count = (code: string): number =>
    lines.filter((line) => line.includes(`"code":"${code}"`)).length;
  assert.equal(count('request.done'), statuses.length + 1);
  assert.equal(count('error.unhandled'), seeded.length);

  assert.equal(found(output), '');
  assert.equal(found(answers), '', 'an answer repeats what was sent');
  // The same scan of the same output does find a person who is in it.
  assert.match(found(output + JSON.stringify(seeded[0])), /member number\n.*seeded value 1\n/);
});
