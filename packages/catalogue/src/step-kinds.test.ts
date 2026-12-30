import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stepKindList, stepKindRows, stepKinds, StepKindsRefused, type StepKind } from './index.ts';

/** The tables that a kind may name, as the product declares its own. */
const tables = ['sample.page', 'sample.run'];

const reading: StepKind = {
  code: 'sample.page_reading',
  of: 'firm',
  class: 'reading',
  runtime: 'python',
  role: 'job_normal',
  maxCrashes: 5,
  maxFailures: 3,
  purposeFrom: 'job',
  owner: { table: 'sample.page', key: 'page_key' },
};
const sealing: StepKind = {
  code: 'sample.sealing',
  of: 'platform',
  class: 'normal',
  runtime: 'none',
  role: 'job_platform',
  maxCrashes: 1,
  maxFailures: 20,
  purposeFrom: 'job',
  owner: { table: 'sample.run', key: 'id' },
};

/** What is wrong with a list, or nothing. */
function problemsIn(kinds: unknown, known: readonly string[] = tables): string[] {
  try {
    stepKindList(kinds as unknown[], known);
    return [];
  } catch (error) {
    assert.ok(error instanceof StepKindsRefused, String(error));
    assert.ok(error.problems.length > 0);
    assert.deepEqual(error.problems, error.problems.toSorted());
    for (const problem of error.problems) assert.match(problem, /^.{1,300}$/);
    return error.problems;
  }
}
/** The same of `sample.page_reading` after a change, without its name. */
function wrongWith(change: object): string[] {
  const start = 'step kind sample.page_reading: ';
  return problemsIn([sealing, { ...reading, ...change }]).map((problem) => {
    assert.ok(problem.startsWith(start), problem);
    return problem.slice(start.length);
  });
}
const without = (field: string): object =>
  Object.fromEntries(Object.entries(reading).filter(([name]) => name !== field));

test('step kinds: a kind has each field in its form, and no other field [ADR-014]', () => {
  assert.deepEqual(wrongWith({}), []);
  for (const code of ['a', `a${'b'.repeat(62)}`, 'a.b', 'a_1.b2']) {
    assert.deepEqual(problemsIn([{ ...reading, code }]), [], code);
  }
  for (const code of ['', 'Sample.page', '1a', '.a', `a${'b'.repeat(63)}`, 'a b', 'a\n', 7]) {
    const [problem = '', ...more] = problemsIn([{ ...reading, code }]);
    assert.match(
      problem,
      /^step kind 1.*: its code is not of the right form; write small letters, digits, dots and underscores, at most 63$/,
    );
    assert.deepEqual(more, []);
  }

  const lists: [keyof StepKind, string][] = [
    ['of', 'firm, platform'],
    ['class', 'interactive, normal, bulk, import, reading'],
    ['runtime', 'none, node, python'],
    ['role', 'job_interactive, job_normal, job_platform, job_bulk, import'],
    ['purposeFrom', 'job, step'],
  ];
  for (const [field, words] of lists) {
    for (const held of ['other', '', null, 1, [words.split(', ')[0]]]) {
      assert.deepEqual(wrongWith({ [field]: held }), [
        `its ${field} is not on the list; write one of ${words}`,
      ]);
    }
  }
  for (const field of ['maxCrashes', 'maxFailures']) {
    for (const held of [1, 20]) assert.deepEqual(wrongWith({ [field]: held }), []);
    for (const held of [0, 21, 1.5, -1, '5', NaN, Infinity, null]) {
      assert.deepEqual(wrongWith({ [field]: held }), [
        `its ${field} is not a whole number from 1 to 20`,
      ]);
    }
  }
  for (const field of Object.keys(reading)) {
    const place = field === 'code' ? 'step kind 1' : 'step kind sample.page_reading';
    const said = [`${place}: ${field} is left out; write it`];
    assert.deepEqual(problemsIn([without(field)]), said);
    assert.deepEqual(problemsIn([{ ...reading, [field]: undefined }]), said);
  }
  assert.deepEqual(wrongWith({ release: 'a1b2c3d' }), [
    '"release" is not a field of a step kind; take it out, or correct its name',
  ]);
});

test('step kinds: what does not go together is refused [ADR-014]', () => {
  const ofPlatform = 'the steps of the platform, and no others, run under the role job_platform';
  const ofPurpose = 'a step of the platform has the purpose of its job';
  const ofImport = 'the class import and the role import go together';
  const ofReading = 'a step of the class reading needs a child program, so its runtime is not none';
  const cases: [object, string[]][] = [
    [{ role: 'job_platform' }, [ofPlatform]],
    [{ of: 'platform' }, [ofPlatform]],
    [{ of: 'platform', role: 'job_platform' }, []],
    [{ of: 'platform', role: 'job_platform', purposeFrom: 'step' }, [ofPurpose]],
    [{ purposeFrom: 'step' }, []],
    [{ class: 'import' }, [ofImport]],
    [{ role: 'import' }, [ofImport]],
    [{ class: 'import', role: 'import' }, []],
    [{ class: 'import', role: 'import', runtime: 'none' }, []],
    [{ runtime: 'none' }, [ofReading]],
    [{ runtime: 'node' }, []],
    [{ class: 'bulk', runtime: 'none' }, []],
  ];
  for (const [change, problems] of cases) {
    assert.deepEqual(wrongWith(change), problems, JSON.stringify(change));
  }
});

test('step kinds: a kind without a durable row of its owner does not build [ADR-014]', () => {
  // @ts-expect-error The owner is left out.
  const none: StepKind = { ...reading, owner: undefined };
  assert.deepEqual(problemsIn([none]), [
    'step kind sample.page_reading: owner is left out; write it',
  ]);
  for (const owner of [null, 'sample.page', ['sample.page', 'id'], 7]) {
    assert.deepEqual(wrongWith({ owner }), [
      'its owner is not { table, key }; name the row that the step locks and tests',
    ]);
  }
  assert.deepEqual(wrongWith({ owner: {} }), [
    'its owner names no key; name the column by which the row is found',
    'its owner names no table that the product declares; correct its name',
  ]);
  assert.deepEqual(wrongWith({ owner: { ...reading.owner, schema: 'sample' } }), [
    '"schema" is not a field of an owner; take it out, or correct its name',
  ]);
  for (const table of ['sample.pages', 'page', 'Sample.page', '', 7, 'sample.page ']) {
    assert.deepEqual(wrongWith({ owner: { table, key: 'id' } }), [
      'its owner names no table that the product declares; correct its name',
    ]);
  }
  for (const key of ['', 'Id', 'a.b', `a${'b'.repeat(63)}`, 'id\n', 7]) {
    assert.deepEqual(wrongWith({ owner: { table: 'sample.page', key } }), [
      'its owner names no key; name the column by which the row is found',
    ]);
  }
  assert.deepEqual(wrongWith({ owner: { table: 'sample.page', key: `a${'b'.repeat(62)}` } }), []);
  // An envelope goes at the end of its step: it is not the durable row, declared or not.
  for (const table of ['queue.step', 'queue.platform_step', 'queue.other']) {
    const wrong = { ...reading, owner: { table, key: 'id' } };
    assert.deepEqual(problemsIn([wrong], [...tables, table]), [
      'step kind sample.page_reading: its owner is a table of the queue; name the durable row of its own',
    ]);
  }
  const alike = { ...reading, owner: { table: 'queued.page', key: 'id' } };
  assert.deepEqual(problemsIn([alike], ['queued.page']), []);
  // The tables are those that it is given, and no others.
  assert.deepEqual(problemsIn([reading], ['sample.run']), [
    'step kind sample.page_reading: its owner names no table that the product declares; correct its name',
  ]);
});

test('step kinds: a list names each kind once, and every problem is told at once [ADR-014]', () => {
  assert.deepEqual(problemsIn([reading, sealing, { ...reading, class: 'bulk' }]), [
    'step kind sample.page_reading: it is declared more than once; give each kind a code of its own',
  ]);
  assert.deepEqual(problemsIn([{ ...reading, maxCrashes: 0, of: 'both' }, null, sealing]), [
    'step kind 2: it is not a step kind; write it as { ... }',
    'step kind sample.page_reading: its maxCrashes is not a whole number from 1 to 20',
    'step kind sample.page_reading: its of is not on the list; write one of firm, platform',
  ]);
  const noList = ['there is no plain list of step kinds'];
  for (const wrong of [null, undefined, {}, { length: 0 }, 'a', new Array(1)]) {
    assert.deepEqual(problemsIn(wrong), noList);
  }
  assert.deepEqual(problemsIn(new Proxy([reading], {})), noList);
  // Nothing of an entry is run, and none is taken that can answer otherwise the next time.
  const computed = Object.defineProperty({ ...reading }, 'class', {
    enumerable: true,
    get: () => assert.fail('It was asked.'),
  });
  assert.match(problemsIn([computed]).join(), /computes its field "class"/);
  assert.match(problemsIn([new Proxy(reading, {})]).join(), /cannot be read/);
  assert.match(wrongWith({ owner: new Proxy(reading.owner, {}) }).join(), /cannot be read/);
  // A problem quotes nothing of an entry but its code and the names of its fields.
  assert.doesNotMatch(problemsIn([{ ...reading, role: 'kept out' }]).join(), /kept out/);
});

test('step kinds: the list that is made is held as it was checked [ADR-014]', () => {
  const first = structuredClone(reading);
  const list = stepKindList([first, sealing], tables);
  assert.deepEqual(list, [reading, sealing]);
  assert.ok(Object.isFrozen(list));
  assert.ok(list.every((kind) => Object.isFrozen(kind) && Object.isFrozen(kind.owner)));
  first.maxCrashes = 99;
  first.owner.table = 'sample.other';
  assert.deepEqual(list, [reading, sealing]);
});

test('step kinds: the list of the product is frozen, and passes the checks [ADR-014]', () => {
  assert.ok(Object.isFrozen(stepKinds));
  assert.deepEqual(
    stepKinds.map(({ code }) => code),
    ['file.check', 'file.read'],
  );
  assert.deepEqual(stepKindList(stepKinds, ['files.received_file', 'files.part']), stepKinds);
});

test('step kinds: the rows for the database are plain, in order, and of a checked list [ADR-014]', () => {
  const expected = [
    {
      code: 'sample.page_reading',
      of: 'firm',
      class: 'reading',
      runtime: 'python',
      role: 'job_normal',
      maxCrashes: 5,
      maxFailures: 3,
      purposeFrom: 'job',
      ownerTable: 'sample.page',
      ownerKey: 'page_key',
    },
    {
      code: 'sample.sealing',
      of: 'platform',
      class: 'normal',
      runtime: 'none',
      role: 'job_platform',
      maxCrashes: 1,
      maxFailures: 20,
      purposeFrom: 'job',
      ownerTable: 'sample.run',
      ownerKey: 'id',
    },
  ];
  assert.deepEqual(stepKindRows(stepKindList([sealing, reading], tables)), expected);
  assert.deepEqual(stepKindRows(stepKindList([reading, sealing], tables)), expected);
  assert.deepEqual(stepKindRows(stepKindList([], tables)), []);
  const many = Array.from({ length: 200 }, (_, n) => ({
    ...reading,
    code: `sample.k${String(n)}`,
  }));
  assert.equal(stepKindRows(stepKindList(many, tables)).length, 200);
  const others: unknown[] = [[reading], [], null, [...stepKindList([reading], tables)]];
  for (const other of others) {
    assert.throws(() => stepKindRows(other as StepKind[]), {
      name: 'TypeError',
      message: 'There are rows only of a list that `stepKindList` made.',
    });
  }
});
