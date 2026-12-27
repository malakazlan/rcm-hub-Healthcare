import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogue, operationName, toolName } from './index.ts';
import { noteAdd, noteRead, problemsOf, sampleActions, wrongWith } from './test-support/samples.ts';

const pattern =
  'its name is not of the form area.verb; write small letters, digits and underscores, with a dot between the parts';
const doubled =
  'its name holds two underscores in a row; write one: two stand for a dot in a tool name';
const long = 'its name is longer than 80 characters; shorten it';
const longPart = 'a part of its name is longer than 32 characters; shorten the part';
const manyParts = 'its name has more than four parts; write area.verb, with two parts more at most';

test('catalogue: a name is stable, unique and maps to a tool name and back [ADR-006]', () => {
  for (const name of [
    'Sample.note_add',
    'sample.note_Add',
    'sample.note add',
    ' sample.note_add',
    'sample.note_add\n',
    'sample.note-add',
    '1sample.note_add',
    'sample.1note',
    'sample._note',
    'sample',
    'sample.',
    '.note_add',
    'sample..note_add',
    'sаmple.note_add', // The second letter is Cyrillic.
    'sample.notiz_für',
    '',
  ]) {
    const label = `entry 2 (${JSON.stringify(name).replace('а', '\\u0430').replace('ü', '\\u00fc')})`;
    assert.deepEqual(problemsOf(noteRead, { ...noteAdd, name }), [`${label}: ${pattern}`], name);
  }
  for (const name of [1, null, ['sample.note_add'], {}]) {
    assert.deepEqual(problemsOf(noteRead, { ...noteAdd, name }), [`entry 2: ${pattern}`]);
  }

  const of80 = `${'a'.repeat(32)}.${'b'.repeat(32)}.${'c'.repeat(14)}`;
  assert.equal(of80.length, 80);
  assert.deepEqual(problemsOf({ ...noteAdd, name: of80 }), []);
  assert.deepEqual(problemsOf({ ...noteAdd, name: `${of80}a` }), [
    `entry 1 ("${of80.slice(0, 79)}…"): ${long}`,
  ]);
  const of32 = 'a'.repeat(32);
  for (const name of [`sample.${of32}`, `${of32}.add`, 'a.b.c.d']) {
    assert.deepEqual(problemsOf({ ...noteAdd, name }), [], name);
  }
  for (const [name, problem] of [
    [`sample.${of32}a`, longPart],
    [`${of32}a.add`, longPart],
    ['a.b.c.d.e', manyParts],
  ] as const) {
    assert.deepEqual(problemsOf({ ...noteAdd, name }), [`entry 1 ("${name}"): ${problem}`]);
  }
  assert.deepEqual(problemsOf({ ...noteAdd, name: 'sample.note__add' }), [
    `entry 1 ("sample.note__add"): ${doubled}`,
  ]);

  const twice = 'it is declared more than once; give each operation a name of its own';
  assert.deepEqual(problemsOf(noteAdd, noteRead, noteAdd), [`sample.note_add: ${twice}`]);
  assert.deepEqual(problemsOf({ ...noteAdd, name: 'a.b' }, { ...noteRead, name: 'a.b' }), [
    `a.b: ${twice}`,
  ]);
  const near = catalogue(
    [
      { ...noteAdd, name: 'a.b_c' },
      { ...noteAdd, name: 'a.b.c' },
    ],
    sampleActions,
  );
  assert.ok(near.ok);
  assert.deepEqual(Object.keys(near.operations), ['a.b_c', 'a.b.c']);
  assert.equal(toolName('a.b_c'), 'a__b_c');
  assert.equal(toolName('a.b.c'), 'a__b__c');
  assert.equal(operationName('a__b_c'), 'a.b_c');
  assert.equal(operationName('a__b__c'), 'a.b.c');
  // A part may end with an underscore; the dot is then the last two of the three.
  assert.equal(toolName('a_.b'), 'a___b');
  assert.equal(operationName('a___b'), 'a_.b');
});

test('names: a thousand valid names map to a thousand tool names and back [ADR-006]', () => {
  const parts = ['a', 'b1', 'a_b', 'a_', 'note', 'z9_x', 'b_1', 'c_d_', 'x0', 'q_r_s'];
  const names = parts.flatMap((first) =>
    parts.flatMap((second) => parts.map((third) => `${first}.${second}.${third}`)),
  );
  assert.equal(names.length, 1000);
  assert.deepEqual(problemsOf(...names.map((name) => ({ ...noteAdd, name }))), []);
  const tools = names.map(toolName);
  assert.equal(new Set(tools).size, 1000);
  assert.ok(tools.every((tool) => /^[a-z0-9_]+$/.test(tool)));
  assert.deepEqual(tools.map(operationName), names);
});

test('names: a text that is no name has no tool name, and the reverse', () => {
  for (const text of [
    '',
    'sample',
    'sample.note_add',
    'sample__note.add',
    'Sample__note_add',
    'sample__',
    '__note_add',
    'sample____note',
    'sample__1note',
    'sample__note add',
    `sample__${'a'.repeat(33)}`,
    'a__b__c__d__e',
  ]) {
    assert.throws(() => operationName(text), /^Error: This is not the tool name/, text);
  }
  assert.equal(operationName(`sample__${'a'.repeat(32)}`).length, 39);
  for (const text of ['', 'sample', 'sample.note__add', 'Sample.note_add', 'sample__note_add']) {
    assert.throws(() => toolName(text), /^Error: This is not the name of an operation/, text);
  }
});

test('catalogue: the context of an entry is one plain word', () => {
  assert.deepEqual(wrongWith({ context: 'other_context2' }), []);
  for (const context of ['Sample', 'sample.note', '2sample', '_sample', 'sample ', '', 1]) {
    assert.deepEqual(wrongWith({ context }), [
      'its context is not one plain word; write small letters, digits and underscores',
    ]);
  }
});
