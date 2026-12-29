import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLogger, createRecorder, type Code, type Fields, type Recorder } from './index.ts';

const program = { service: 'keys', build: 'dev' };
const uuid = (tail: string): string => `018f4e2a-0000-7000-8000-0000000000${tail}`;

/** A recorder whose lines are kept. */
function recorded(options = program): { record: Recorder; lines: () => string[] } {
  let text = '';
  const record = createRecorder(options, (line) => (text += line));
  return { record, lines: () => text.split('\n').slice(0, -1) };
}
const parsed = (line: string | undefined): Record<string, unknown> =>
  JSON.parse(line ?? '') as Record<string, unknown>;

const every: Required<Fields> = {
  op: 'object.open',
  firm: uuid('01'),
  practice: uuid('02'),
  object: uuid('03'),
  request: uuid('04'),
  identity: 'api',
  actor: uuid('05'),
  job: uuid('06'),
  component: 'file_service',
  count: 5,
  ms: 4.5,
  bytes: 3,
  length: 2,
  status: 1,
  answer: 'ok',
  reason: 'read',
  profile: 'start',
  why: 'ECONNREFUSED',
};

test('logger: the line of a key names who asked, for what and why, in a fixed order [NFR-KEY-05]', () => {
  const { record, lines } = recorded();
  // Given in the other order.
  record('info', 'keys.open', Object.fromEntries(Object.entries(every).reverse()));
  const [line] = lines();
  assert.equal(lines().length, 1);
  assert.equal(
    line?.replace(/"time":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z",/, ''),
    '{"level":"info","service":"keys","build":"dev","code":"keys.open","op":"object.open",' +
      `"firm":"${uuid('01')}","practice":"${uuid('02')}","object":"${uuid('03')}",` +
      `"request":"${uuid('04')}","identity":"api","actor":"${uuid('05')}","job":"${uuid('06')}",` +
      '"component":"file_service","count":5,"ms":4.5,"bytes":3,"length":2,"status":1,' +
      '"answer":"ok","reason":"read","profile":"start","why":"ECONNREFUSED"}',
  );
});

test('logger: a recorder writes the bytes that the logger writes [NFR-KEY-05]', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  let logged = '';
  const log = createLogger(program, (line) => (logged += line));
  const { record, lines } = recorded();
  for (const level of ['info', 'warn'] as const) {
    for (const code of ['keys.fetch', 'keys.no_root', 'service.start'] as const) {
      for (const fields of [every, {}, undefined, { op: 'leaf.fetch', count: 2 }]) {
        log[level](code, fields);
        record(level, code, fields);
      }
    }
  }
  // And where something is dropped, though the recorder then says so.
  const wrong = { firm: 'Ann', patient: 1 } as Fields;
  log.info('keys.make', wrong);
  assert.throws(() => {
    record('info', 'keys.make', wrong);
  });
  assert.equal(lines().length, 25);
  assert.equal(`${lines().join('\n')}\n`, logged);
});

test('logger: a recorder throws when its line is not written, or not whole [NFR-KEY-05]', () => {
  const lost = createRecorder(program, () => {
    throw new Error('sink');
  });
  assert.throws(() => {
    lost('info', 'keys.fetch', { op: 'leaf.fetch' });
  }, /sink/);

  // No word of what was dropped is in the line or in the error.
  const seed = ['Exam', 'ple'].join('');
  const notWhole = { name: 'Error', message: 'a part of the line was dropped' };
  const text = ['op', 'firm', 'practice', 'object', 'request', 'identity', 'actor', 'job'];
  for (const key of [...text, 'component', 'answer', 'reason', 'why', 'count', 'ms', 'patient']) {
    for (const value of [seed, [seed], { seed }, undefined]) {
      const { record, lines } = recorded();
      assert.throws(
        () => {
          record('warn', 'keys.refused', { [key]: value });
        },
        notWhole,
        key,
      );
      assert.equal(lines().length, 1, 'the rest of it is written');
      assert.equal(parsed(lines()[0]).dropped, 1);
      assert.ok(!lines().join('').includes(seed), key);
    }
  }
  assert.throws(() => {
    recorded().record('info', seed as Code);
  }, notWhole);
  for (const options of [
    { service: seed, build: 'dev' },
    { service: 'keys', build: seed },
  ]) {
    assert.throws(() => {
      recorded(options).record('info', 'keys.make');
    }, notWhole);
  }
});

test('logger: each new field has one form [ADR-044]', () => {
  const isTaken = (fields: Fields): boolean => {
    try {
      recorded().record('info', 'keys.open', fields);
      return true;
    } catch {
      return false;
    }
  };
  for (const key of ['practice', 'object', 'job']) {
    assert.ok(isTaken({ [key]: uuid('0a') }), key);
    for (const value of ['', 'api', uuid('0a').toUpperCase(), `${uuid('0a')}\n`, `{${uuid('0a')}}`])
      assert.ok(!isTaken({ [key]: value }), `${key} ${value}`);
  }
  for (const key of ['identity', 'component']) {
    for (const value of ['api', 'file_service', 'a'.repeat(32)]) {
      assert.ok(isTaken({ [key]: value }), `${key} ${value}`);
    }
    for (const value of ['', 'Api', 'api/1', 'api.x', 'api\0', uuid('0a'), 'a'.repeat(33)])
      assert.ok(!isTaken({ [key]: value }), `${key} ${value}`);
  }
});
