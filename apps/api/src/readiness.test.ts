import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Reach } from '@rcm/data';
import { createLogger } from '@rcm/logger';
import { readiness } from './readiness.ts';

const away = (why: string): Reach => ({ reached: false, why });
const there: Reach = { reached: true };

/** A database whose answers the test gives, in the order it wants, and what was logged. */
function probed(): {
  ask: () => { answer: (reach: Reach) => void; ready: Promise<boolean> };
  told: () => unknown[][];
} {
  let text = '';
  const log = createLogger({ service: 'api', build: 'dev' }, (line) => (text += line));
  const waiting: ((reach: Reach) => void)[] = [];
  const isReady = readiness(log, () => new Promise((resolve) => waiting.push(resolve)));
  return {
    ask: () => {
      const ready = isReady();
      const answer = waiting.shift();
      assert.ok(answer);
      return { answer, ready };
    },
    told: () =>
      text
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => {
          const { level, code, why, ...rest } = JSON.parse(line) as Record<string, unknown>;
          assert.deepEqual(Object.keys(rest), ['time', 'service', 'build']);
          return why === undefined ? [level, code] : [level, code, why];
        }),
  };
}

test('readiness: a line when the answer changes, and at the first asking if it is no [NFR-OPS]', async () => {
  const { ask, told } = probed();
  const next = async (reach: Reach): Promise<unknown[][]> => {
    const { answer, ready } = ask();
    answer(reach);
    assert.equal(await ready, reach.reached);
    return told();
  };
  const first = ['warn', 'database.unreachable', 'ECONNREFUSED'];
  assert.deepEqual(await next(away('ECONNREFUSED')), [first]);
  // Another reason is not another answer: reasons change from probe to probe.
  for (let turn = 0; turn < 1000; turn += 1) {
    await next(away(turn % 2 === 0 ? 'late' : 'ECONNRESET'));
  }
  assert.deepEqual(told(), [first]);
  const back = ['info', 'database.reachable'];
  assert.deepEqual(await next(there), [first, back]);
  assert.deepEqual(await next(there), [first, back]);
  assert.deepEqual(await next(away('busy')), [
    first,
    back,
    ['warn', 'database.unreachable', 'busy'],
  ]);
});

test('readiness: a first answer that is yes writes nothing, and a later no does [NFR-OPS]', async () => {
  const { ask, told } = probed();
  for (const reach of [there, there]) {
    const { answer, ready } = ask();
    answer(reach);
    assert.equal(await ready, true);
  }
  assert.deepEqual(told(), []);
  const { answer, ready } = ask();
  answer(away('28000'));
  assert.equal(await ready, false);
  assert.deepEqual(told(), [['warn', 'database.unreachable', '28000']]);
});

test('readiness: probes at once that see one change write one line, in whatever order they end [NFR-OPS]', async () => {
  const { ask, told } = probed();
  const start = ask();
  start.answer(there);
  await start.ready;

  const probes = Array.from({ length: 50 }, () => ask());
  // Each is answered as the database was when it was asked: before it went, or after.
  for (const [at, { answer, ready }] of probes.entries()) {
    const reach: Reach = at % 3 === 0 ? there : away('ECONNRESET');
    answer(reach);
    assert.equal(await ready, reach.reached);
  }
  assert.deepEqual(told(), [['warn', 'database.unreachable', 'ECONNRESET']]);

  // One that began after the change is heard again.
  const later = ask();
  later.answer(there);
  assert.equal(await later.ready, true);
  assert.deepEqual(told().slice(1), [['info', 'database.reachable']]);
});
