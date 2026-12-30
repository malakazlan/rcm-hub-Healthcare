import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { codes } from './codes.ts';
import { createLogger, type Fields, type Logger } from './index.ts';

type Line = Record<string, unknown> & { error?: Record<string, unknown>; dropped?: number };

/** A logger whose lines are kept, and what it wrote. */
function captured(service = 'server', build = 'dev'): { log: Logger; text: () => string } {
  let text = '';
  const log = createLogger({ service, build }, (line) => (text += line));
  return { log, text: () => text };
}

/** Runs one log call and returns its one line. */
function lineOf(call: (log: Logger) => void): Line {
  const { log, text } = captured();
  call(log);
  assert.match(text(), /^[^\n]+\n$/);
  return JSON.parse(text()) as Line;
}

// Invented, and joined at run time so that no file holds something that looks like a person.
const seeds = {
  name: ['Ann', 'Example'].join(' '),
  born: ['02', '29', '1980'].join('/'),
  member: ['XQ', '000', '111'].join(' '),
  sentence: ['The patient', 'called about', 'the bill.'].join(' '),
  // The same kinds without a space or a slash: one word each, as an identifier would be.
  familyName: ['Exam', 'ple'].join(''),
  bornAsDate: ['1980', '02', '29'].join('-'),
  memberAsWord: ['XQ', '000', '111'].join(''),
};
const untyped = (value: unknown): Fields => value as Fields;
/** Identifiers as we make them. */
const ids = {
  firm: '018f4e2a-0000-7000-8000-000000000001',
  request: '018f4e2a-0000-7000-8000-000000000002',
  actor: '018f4e2a-0000-7000-8000-000000000003',
};

test('logger: a seeded value in any position never reaches the output [ADR-044]', () => {
  for (const [kind, seed] of Object.entries(seeds)) {
    const { log, text } = captured(seed, seed);
    for (const key of [
      'op',
      'firm',
      'request',
      'actor',
      'count',
      'ms',
      'bytes',
      'length',
      'status',
      'answer',
      'reason',
      'why',
    ]) {
      for (const value of [seed, [seed], { seed }]) {
        log.info('service.start', untyped({ [key]: value }));
      }
    }
    log.info(seed as 'service.start', untyped({ [seed]: 1, note: seed }));
    log.warn('service.stop', untyped(seed));

    const error = new TypeError(seed, { cause: new Error(seed) });
    log.error('error.unhandled', error, untyped({ [seed]: seed }));
    log.error('error.unhandled', Object.assign(new Error(seed), { code: seed, detail: seed }));
    log.error('error.unhandled', Object.assign(new Error('x'), { name: seed, stack: seed }));
    log.error('error.unhandled', new AggregateError([error], seed));
    // A class is named in code, and one word cannot be told from a class name: so a name
    // that could not be one is dropped, and the others are the class's own.
    log.error(
      'error.unhandled',
      new (class extends Error {
        static override name = /^\w+$/.test(seed) ? 'Named' : seed;
      })(),
    );
    log.error('error.unhandled', seed);
    log.error('error.unhandled', { [seed]: seed, message: seed });

    const lines = text().trimEnd().split('\n');
    assert.equal(lines.length, 12 * 3 + 9);
    for (const line of lines) {
      assert.doesNotThrow(() => JSON.parse(line) as unknown);
      assert.equal(line.includes(seed), false, `the ${kind} is in the output`);
    }
  }
});

test("logger: an error's message is not logged, its class, code and first own frame are [ADR-044 S19]", () => {
  class ClaimError extends Error {
    code = 'claim.not_found';
  }
  const fail = (): Error => new ClaimError(seeds.sentence, { cause: new Error(seeds.name) });
  const failure = fail();
  const { error } = lineOf((log) => {
    log.error('error.unhandled', failure);
  });
  assert.ok(error);
  assert.deepEqual(Object.keys(error), ['class', 'code', 'frames', 'fingerprint']);
  assert.equal(error.class, 'ClaimError');
  assert.equal(error.code, 'claim.not_found');
  const frames = error.frames as string[];
  assert.equal(frames.length, 2);
  for (const frame of frames) assert.match(frame, /^packages\/logger\/src\/index\.test\.ts:\d+$/);
  const written = createHash('sha256')
    .update(['ClaimError', ...frames].join('\n'))
    .digest('hex');
  assert.equal(error.fingerprint, written.slice(0, 16));
});

test('logger: only frames of our own files are named, and a message cannot pose as one', () => {
  const framesOf = (stack: string, message = 'x'): unknown =>
    lineOf((log) => {
      log.error('error.unhandled', Object.assign(new Error(message), { stack }));
    }).error?.frames;
  const root = join(import.meta.dirname, '../../..');
  const url = (path: string): string => pathToFileURL(join(root, path)).href;

  const stack = [
    'Error: x',
    '    at node:internal/process/task_queues:105:5',
    `    at read (${url('node_modules/eslint/lib/api.js')}:1:2)`,
    `    at gone (${url(`packages/${seeds.name}.ts`)}:1:2)`,
    `    at async Object.open [as run] (${url('packages/logger/src/index.ts')}:7:2)`,
    `    at ${url('packages/logger/src/codes.ts')}:8:2`,
    `    at ${url('eslint.config.js')}:9:2`,
  ].join('\n');
  const ours = ['packages/logger/src/index.ts:7', 'packages/logger/src/codes.ts:8'];
  assert.deepEqual(framesOf(stack), ours);
  assert.deepEqual(framesOf(stack, 'changed after the stack was taken'.repeat(9)), ours);

  const posing = `first\n    at ${url('eslint.config.js')}:1980:2`;
  const { error } = lineOf((log) => {
    log.error('error.unhandled', new Error(posing));
  });
  assert.equal(JSON.stringify(error).includes('1980'), false);
  assert.deepEqual(framesOf(''), []);
});

test('logger: a field that is not on the list is a type error and is dropped at run time [NFR-SEC-09]', () => {
  const line = lineOf((log) => {
    // @ts-expect-error -- a key that is not on the list does not compile
    log.info('service.start', { op: 'claims.read', patient: 'a' });
  });
  assert.equal(line.op, 'claims.read');
  assert.equal('patient' in line, false);
  assert.equal(line.dropped, 1);

  const mixed = lineOf((log) => {
    // @ts-expect-error -- neither does text where a number belongs
    log.info('service.start', { count: '3', ms: Number.NaN, firm: 'a b', bytes: 4 });
  });
  assert.deepEqual(
    [mixed.count, mixed.ms, mixed.firm, mixed.bytes, mixed.dropped],
    ['[dropped]', '[dropped]', '[dropped]', 4, 3],
  );

  const unknownCode = lineOf((log) => {
    // @ts-expect-error -- nor does a code that is not in codes.ts
    log.info('made.up');
  });
  assert.deepEqual([unknownCode.code, unknownCode.dropped], ['[dropped]', 1]);

  const actorOf = (actor: string): unknown =>
    lineOf((log) => {
      log.info('service.start', { actor });
    }).actor;
  assert.equal(actorOf(ids.actor), ids.actor);
  for (const wrong of ['', ids.actor.toUpperCase(), `${ids.actor}\n`, ids.actor.slice(1), 'u1']) {
    assert.equal(actorOf(wrong), '[dropped]');
  }
  const opOf = (op: string): unknown =>
    lineOf((log) => {
      log.info('service.start', { op });
    }).op;
  assert.equal(opOf('claim.list'), 'claim.list');
  for (const wrong of ['claim', 'Claim.list', 'claim.', 'claim list', '1.2']) {
    assert.equal(opOf(wrong), '[dropped]');
  }
  for (const field of ['answer', 'reason', 'profile'] as const) {
    const wordOf = (word: string): Line =>
      lineOf((log) => {
        log.info('service.start', { [field]: word });
      });
    for (const word of ['a', 'refused', 'not_found', 'a'.repeat(32)]) {
      assert.equal(wordOf(word)[field], word);
    }
    const wrong = [
      '',
      '_a',
      'Refused',
      'not found',
      'not.found',
      'a1',
      'a-b',
      'a\n',
      'a'.repeat(33),
    ];
    for (const word of wrong) {
      const line = wordOf(word);
      assert.deepEqual([line[field], line.dropped], ['[dropped]', 1], JSON.stringify(word));
    }
  }
  const whyOf = (why: string): Line =>
    lineOf((log) => {
      log.warn('database.unreachable', { why });
    });
  for (const why of [
    ...['late', 'busy', 'unknown', '28000', '08P01', 'ECONNREFUSED', 'EAI_AGAIN', 'E2BIG'],
    ...['not_believed', 'away', 'files', 'refused'],
    ...['DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', `E${'A'.repeat(39)}`],
  ]) {
    assert.equal(whyOf(why).why, why);
  }
  for (const why of [
    ...[
      '',
      'Refused',
      'away ',
      'believed',
      'E',
      '2800',
      '28000\n',
      'ECONNREFUSED 127.0.0.1:6432',
      '/etc/ssl/ca.crt',
    ],
    ...['econnrefused', 'EXAMPLE_', 'late ', 'NOBODY', 'RCM1234', `E${'A'.repeat(40)}`],
  ]) {
    const line = whyOf(why);
    assert.deepEqual([line.why, line.dropped], ['[dropped]', 1], JSON.stringify(why));
  }
  const startOf = (service: string, build: string): unknown[] => {
    const { log, text } = captured(service, build);
    log.info('service.start');
    const line = JSON.parse(text()) as Line;
    return [line.service, line.build];
  };
  assert.deepEqual(startOf('job-runner', '0a1b2c3'), ['job-runner', '0a1b2c3']);
  assert.deepEqual(startOf('Job Runner', 'v1'), ['[dropped]', '[dropped]']);
});

test('logger: the codes are these, and no others [ADR-044]', () => {
  assert.deepEqual(codes, [
    'service.start',
    'service.stop',
    'request.done',
    'seed.done',
    'error.unhandled',
    'operation.refused',
    'operation.failed',
    'operation.deadlock',
    'operation.unrecorded',
    'operation.after_commit',
    'catalogue.refused',
    'database.unreachable',
    'database.reachable',
    'keys.fetch',
    'keys.open',
    'keys.make',
    'keys.refused',
    'keys.unopenable',
    'keys.zero',
    'keys.no_root',
    'keys.no_platform',
    'keys.ready',
    'key_client.silent',
    'key_client.defect',
    'key_client.wrong_id',
    'channel.lost',
    'channel.back',
    'channel.refused',
    'queue.kind_left_out',
    'queue.call_failed',
    'leases.not_extended',
    'upload.quarantine_missing',
    'upload.firm_without_keys',
    'upload.storage_unavailable',
    'upload.chunk_file_not_removed',
    'upload.object_not_removed',
    'file.check.wrong_runner',
    'file.check.crashed',
    'file.check.failed',
    'file.check.keys_unavailable',
    'file.check.storage_unavailable',
    'file.check.object_unreadable',
    'file.check.object_not_removed',
    'file.check.directory_not_removed',
    'file.read.wrong_runner',
    'file.read.crashed',
    'file.read.failed',
    'file.read.keys_unavailable',
    'file.read.storage_unavailable',
    'file.read.kind_unknown',
    'file.read.object_missing',
    'file.read.object_unreadable',
    'file.read.reader_version',
    'file.read.object_not_removed',
    'file.read.directory_not_removed',
    'page.size_differs',
    'layer.failed',
    'layer.over_limit',
    'scanner.captured',
    'scanner.clock',
    'scanner.unavailable',
    'files.on',
    'files.off',
    'files.location_unknown',
    'download.storage_unavailable',
    'download.not_withheld',
    'page.draw_failed',
    'page.draw_refused',
    'page.kind_unknown',
    'page.needs_remask',
    'page.kept_image_differs',
    'page.object_missing',
    'page.cache_differs',
    'page.cache_full',
    'mask.old_image_kept',
  ]);
});

test('logger: a line is JSON with its keys in a fixed order and the time in UTC', () => {
  const line = lineOf((log) => {
    log.warn('service.stop', {
      why: 'ECONNREFUSED',
      profile: 'start',
      reason: 'firm_state',
      answer: 'refused',
      status: 1,
      length: 2,
      bytes: 3,
      ms: 4.5,
      count: 5,
      actor: ids.actor,
      request: ids.request,
      firm: ids.firm,
      op: 'a.b',
    });
  });
  const { time, ...rest } = line;
  assert.match(String(time), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(Object.keys(line)[0], 'time');
  assert.equal(
    JSON.stringify(rest),
    '{"level":"warn","service":"server","build":"dev","code":"service.stop","op":"a.b",' +
      `"firm":"${ids.firm}","request":"${ids.request}","actor":"${ids.actor}",` +
      '"count":5,"ms":4.5,"bytes":3,"length":2,"status":1,"answer":"refused","reason":"firm_state",' +
      '"profile":"start","why":"ECONNREFUSED"}',
  );
});

test('logger: writes to standard output unless given another sink', () => {
  const program =
    `import { createLogger } from ${JSON.stringify(new URL('index.ts', import.meta.url).href)};\n` +
    `createLogger({ service: 'server', build: 'dev' }).info('service.start');\n`;
  const { stdout, stderr } = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', program],
    { encoding: 'utf8' },
  );
  assert.equal(stderr, '');
  assert.match(stdout, /^\{"time":.*"code":"service\.start"\}\n$/);
});

test('logger: never throws into its caller, and still writes the line', () => {
  const hostile = new Proxy(new Error('x'), {
    get: () => {
      throw new Error('get');
    },
    getPrototypeOf: () => {
      throw new Error('prototype');
    },
  });
  const withGetter = {
    get op(): string {
      throw new Error('get');
    },
  };
  const unlistable = new Proxy(
    {},
    {
      ownKeys: () => {
        throw new Error('keys');
      },
    },
  );
  const { log, text } = captured();
  log.error('error.unhandled', hostile);
  log.info('service.start', withGetter);
  log.info('service.start', unlistable);
  log.info('service.start', untyped(null));
  for (const thrown of [undefined, null, 1, Symbol('s'), Object.create(null)]) {
    log.error('error.unhandled', thrown);
  }
  assert.equal(text().trimEnd().split('\n').length, 9);

  const broken = createLogger({ service: 'server', build: 'dev' }, () => {
    throw new Error('sink');
  });
  assert.doesNotThrow(() => {
    broken.info('service.start');
  });
});
