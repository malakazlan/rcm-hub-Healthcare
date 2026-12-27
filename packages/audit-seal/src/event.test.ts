import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  eventBytes,
  eventColumns,
  eventHash,
  recordColumns,
  type AuditEvent,
  type EventRecord,
} from './index.ts';
import { eventVectors, firstOf, hex } from './test-support/vectors.ts';

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const firm = uuid('0a');
const none = Object.fromEntries(eventColumns.map(({ name }) => [name, null]));
/** An event with only its fixed fields, and what is said besides. */
const event = (given: Record<string, unknown> = {}): AuditEvent =>
  ({
    ...none,
    id: uuid('01'),
    firm_id: firm,
    occurred_at: { microseconds: 1n },
    on_behalf: 'none',
    action: 'claim.view',
    outcome: 'done',
    part_count: 0,
    ...given,
  }) as unknown as AuditEvent;
const record = (position: number, given: Record<string, unknown> = {}): EventRecord => ({
  position,
  firm_id: firm,
  practice_id: null,
  record_type: 'role',
  record_identifier: uuid('31'),
  patient_identifier: null,
  ...given,
});

const bytesOf = (given: Record<string, unknown>): string => hex(eventBytes(event(given), []));
/** The bytes that a value of one column adds in the place of the one byte of nothing. */
function encoded(column: string, value: unknown): string {
  const [empty, filled] = [bytesOf({ [column]: null }), bytesOf({ [column]: value })];
  assert.notEqual(empty, filled);
  let start = 0;
  while (empty.slice(start, start + 2) === filled.slice(start, start + 2)) start += 2;
  assert.equal(empty.slice(start, start + 2), '00');
  const rest = empty.length - start - 2;
  assert.equal(filled.slice(filled.length - rest), empty.slice(start + 2));
  return filled.slice(start, filled.length - rest);
}
/** The object with a field that a loop over it does not meet. */
const hidden = (object: object, name: string, value: unknown): object =>
  Object.defineProperty({ ...object }, name, { value, enumerable: false });
const refused = (given: Record<string, unknown>, message: RegExp): void => {
  assert.throws(() => eventBytes(event(given), []), message, String(Object.keys(given)));
};

test('seal: the bytes of an event hold every column and every record row [ADR-005]', () => {
  // Written by hand from the format. An empty column is one byte.
  const expected = [
    '01', // the version
    '01 00000010 0193a000000070008000000000000001', // id
    '01 00000010 0193a00000007000800000000000000a', // firm_id
    '00 00', // practice_id, practice_identifier
    '01 00000008 0000000000000001', // occurred_at
    '00 00 00', // actor_identifier, actor_roles, job_id
    '01 00000004 6e6f6e65', // on_behalf
    '00 00 00 00 00 00', // agent_task_id to tool
    '01 0000000a 636c61696d2e76696577', // action
    '00 00 00 00', // record_type to page_number
    '01 00000004 646f6e65', // outcome
    '00 00 00 00 00 00 00 00 00 00 00 00', // session_id to record_list
    '01 00000004 00000002', // part_count
    '01 00000020', // detail: 4 + 14 + 14 bytes
    '00000002', // its names
    '00000001 61 03 000000000000000c', // a: 12
    '00000001 62 04 00000004 72657374', // b: 'rest'
    '00000002', // the record rows
    '01 00000004 00000001', // position
    '01 00000010 0193a00000007000800000000000000a', // firm_id
    '00', // practice_id
    '01 00000004 726f6c65', // record_type
    '01 00000010 0193a000000070008000000000000031', // record_identifier
    '00', // patient_identifier
    '01 00000004 00000002',
    '01 00000010 0193a00000007000800000000000000a',
    '01 00000010 0193a0000000700080000000000000a1',
    '01 00000005 636c61696d',
    '01 00000010 0193a000000070008000000000000032',
    '01 00000010 0193a000000070008000000000000033',
  ];
  const given = event({ part_count: 2, detail: { b: 'rest', a: 12 } });
  const records = [
    record(1),
    record(2, {
      practice_id: uuid('a1'),
      record_type: 'claim',
      record_identifier: uuid('32'),
      patient_identifier: uuid('33'),
    }),
  ];
  const bytes = eventBytes(given, records);
  assert.equal(hex(bytes), expected.join('').replaceAll(' ', ''));
  assert.equal(hex(eventHash(given, records)), createHash('sha256').update(bytes).digest('hex'));

  // Every column stands in it, in its place: one filled at a time moves no other.
  assert.equal(eventColumns.length, 35);
  const all = firstOf(eventVectors);
  assert.deepEqual(
    Object.entries(all.event).filter(([, value]) => value === null),
    [],
    'the first vector fills every column',
  );
  let at = 1;
  const wide = eventBytes(all.event, all.records);
  const view = new DataView(wide.buffer, wide.byteOffset, wide.byteLength);
  const present = (columns: readonly unknown[]): boolean[] =>
    columns.map(() => {
      const isPresent = view.getUint8(at) === 1;
      at += isPresent ? 5 + view.getUint32(at + 1) : 1;
      return isPresent;
    });
  assert.ok(present(eventColumns).every(Boolean));
  assert.equal(view.getUint32(at), 3);
  at += 4;
  assert.deepEqual(
    all.records.map(() => present(recordColumns)),
    [
      [true, true, true, true, true, true],
      [true, true, true, true, true, true],
      [true, true, false, true, true, false],
    ],
  );
  assert.equal(at, wide.byteLength);
});

test('seal: each vector gives its bytes and its hash [ADR-005]', () => {
  assert.ok(eventVectors.length >= 5);
  for (const { name, event: given, records, bytes, hash } of eventVectors) {
    assert.equal(hex(eventBytes(given, records)), bytes, name);
    assert.equal(hex(eventHash(given, records)), hash, name);
  }
});

test('seal: a change to any field or record row changes the hash [FR-P3-006]', () => {
  const { event: whole, records } = firstOf(eventVectors);
  const other: Record<string, unknown> = {
    uuid: uuid('ff'),
    text: 'other',
    'text[]': ['biller', 'team_leader'],
    integer: 77,
    'timestamp with time zone': '2026-12-26T03:04:05.678902Z',
    bytea: new Uint8Array(32),
    inet: '2001:db8::8',
    jsonb: { kind: 'claim', count: 13 },
  };
  const seen = new Map<string, string>();
  const differs = (what: string, given: AuditEvent, rows: readonly EventRecord[]): void => {
    const hash = hex(eventHash(given, rows));
    assert.equal(seen.get(hash), undefined, `${what} gives the hash of another event`);
    seen.set(hash, what);
  };
  differs('the event', whole, records);
  for (const { name, type, required } of eventColumns) {
    // These two are tied to the record rows, and are changed with them below.
    if (name === 'part_count' || name === 'firm_id') continue;
    differs(name, { ...whole, [name]: other[type] }, records);
    if (!required) differs(`${name} empty`, { ...whole, [name]: null }, records);
  }
  differs(
    'firm_id',
    { ...whole, firm_id: uuid('0b') },
    records.map((row) => ({ ...row, firm_id: uuid('0b') })),
  );
  for (const [index, row] of records.entries()) {
    const changed = (given: Partial<EventRecord>): EventRecord[] =>
      records.with(index, { ...row, ...given });
    const place = String(index);
    differs(`${place} practice_id`, whole, changed({ practice_id: uuid('fe') }));
    differs(`${place} record_type`, whole, changed({ record_type: 'other' }));
    differs(`${place} record_identifier`, whole, changed({ record_identifier: uuid('fe') }));
    differs(`${place} patient_identifier`, whole, changed({ patient_identifier: uuid('fd') }));
    if (row.practice_id !== null)
      differs(`${place} no practice`, whole, changed({ practice_id: null }));
    const rest = records
      .filter((one) => one !== row)
      .map((one, position) => ({ ...one, position: position + 1 }));
    differs(`${place} taken out`, { ...whole, part_count: 2 }, rest);
  }
  const renumbered = (rows: readonly EventRecord[]): EventRecord[] =>
    rows.map((row, index) => ({ ...row, position: index + 1 }));
  differs('two rows turned', whole, renumbered(records.toReversed()));
  differs('no rows', { ...whole, part_count: 0 }, []);

  // A row out of its place, a count that differs and a row of another firm are refused.
  const three = event({ part_count: 3 });
  const rows = [record(1), record(2), record(3)];
  assert.ok(eventBytes(three, rows));
  for (const positions of [
    [2, 1, 3],
    [0, 1, 2],
    [1, 2, 4],
    [1, 1, 2],
    [2, 3, 4],
  ]) {
    const placed = positions.map((position) => record(position));
    assert.throws(() => eventBytes(three, placed), /position/, String(positions));
  }
  assert.throws(() => eventBytes(three, rows.slice(0, 2)), /part_count/);
  assert.throws(() => eventBytes(three, []), /part_count/);
  assert.throws(() => eventBytes(event(), [record(1)]), /part_count/);
  assert.throws(() => eventBytes(three, new Array<EventRecord>(3)), TypeError);
  const mixed = rows.with(1, record(2, { firm_id: uuid('0b') }));
  assert.throws(() => eventBytes(three, mixed), /another firm/);
  // The same firm in capitals is the same firm.
  const capitals = rows.with(1, record(2, { firm_id: firm.toUpperCase() }));
  assert.deepEqual(eventBytes(three, capitals), eventBytes(three, rows));
});

test('seal: no two events share their bytes, whatever moves between two fields [FR-P3-006]', () => {
  // Each pair would be one text of bytes without the length, the presence byte or both.
  for (const [one, two] of [
    [
      { tool: 'ab', action: 'c' },
      { tool: 'a', action: 'bc' },
    ],
    [
      { tool: 'a\u0001b', action: 'c' },
      { tool: 'a', action: 'b\u0001c' },
    ],
    [
      { tool: null, action: 'a' },
      { tool: '', action: 'a' },
    ],
    [
      { country: 'US', reason_code: null },
      { country: null, reason_code: 'US' },
    ],
    [{ actor_roles: null }, { actor_roles: [] }],
    [{ actor_roles: [] }, { actor_roles: [''] }],
    [{ actor_roles: ['ab', 'c'] }, { actor_roles: ['a', 'bc'] }],
    [{ actor_roles: ['a', 'b'] }, { actor_roles: ['b', 'a'] }],
    [{ detail: null }, { detail: {} }],
    [{ detail: { ab: 'c' } }, { detail: { a: 'bc' } }],
    [{ detail: { a: null } }, { detail: { a: false } }],
    [{ detail: { a: null } }, { detail: { a: [null] } }],
    [{ detail: { a: null } }, { detail: { a: '' } }],
    [{ detail: { a: '' } }, { detail: { a: [] } }],
    [{ detail: { a: 1 } }, { detail: { a: '1' } }],
    [{ detail: { a: 1 } }, { detail: { a: true } }],
    [{ detail: { a: ['b', 'c'] } }, { detail: { a: ['c', 'b'] } }],
    [
      { occurred_at: '2026-12-26T03:04:05.000001Z' },
      { occurred_at: '2026-12-26T03:04:05.000002Z' },
    ],
    [{ source_address: '192.0.2.17' }, { source_address: '::ffff:192.0.2.17' }],
    [{ source_address: '192.0.2.17' }, { source_address: '192.0.2.17/24' }],
  ] as const) {
    const [first, second] = [eventHash(event(one), []), eventHash(event(two), [])];
    assert.notDeepEqual(first, second, JSON.stringify([one, two]));
  }
});

test('seal: a text is its UTF-8 bytes as given, and half a character is refused [ADR-005]', () => {
  assert.equal(encoded('tool', ''), '0100000000');
  assert.equal(encoded('tool', 'Ω漢'), '0100000005cea9e6bca2');
  assert.equal(encoded('tool', '😀'), '0100000004f09f9880');
  // One letter written in two ways is two texts: nothing is normalised.
  assert.equal(encoded('tool', '\u00e9'), '0100000002c3a9');
  assert.equal(encoded('tool', 'e\u0301'), '010000000365cc81');
  for (const half of ['\ud83d', 'a\ude00b', '\ude00\ud83d']) {
    refused({ tool: half }, /^TypeError: tool: not a text$/);
    refused({ actor_roles: [half] }, /actor_roles: not a text/);
    refused({ detail: { a: half } }, /detail: not a text/);
    refused({ detail: { [half]: 1 } }, /detail: not a text/);
  }
  refused({ tool: 7 }, /tool: not a text/);

  assert.equal(encoded('actor_roles', []), '010000000400000000');
  assert.equal(encoded('actor_roles', ['a', '']), '010000000d00000002000000016100000000');
  refused({ actor_roles: ['a', null] }, /actor_roles: not a text/);
  // eslint-disable-next-line no-sparse-arrays -- a hole is what is tested
  refused({ actor_roles: ['a', , 'b'] }, /actor_roles: not a text/);
  refused({ actor_roles: 'biller' }, /actor_roles: not a list/);
});

test('seal: an identifier is its 16 bytes, a hash its own, an integer 32 bits [ADR-005]', () => {
  const lower = '0193abcd-ef00-7000-8000-0000000000ff';
  assert.equal(encoded('job_id', lower), '01000000100193abcdef007000800000000000' + '00ff');
  assert.equal(encoded('job_id', lower.toUpperCase()), encoded('job_id', lower));
  for (const wrong of [
    '',
    'x',
    lower.replaceAll('-', ''),
    `{${lower}}`,
    `${lower}\n`,
    ` ${lower}`,
    lower.replace('f', 'g'),
    `${lower}0`,
    `0193abcde-f00-7000-8000-0000000000ff`,
    7,
  ]) {
    refused({ job_id: wrong }, /job_id: not a uuid/);
  }

  assert.equal(encoded('content_hash', Uint8Array.of(0, 255)), '010000000200ff');
  for (const wrong of ['00ff', [0, 255], new ArrayBuffer(2)]) {
    refused({ content_hash: wrong }, /content_hash: not bytes/);
  }

  assert.equal(encoded('page_number', 0), '010000000400000000');
  assert.equal(encoded('page_number', -0), '010000000400000000');
  assert.equal(encoded('page_number', 2_147_483_647), '01000000047fffffff');
  assert.equal(encoded('page_number', -2_147_483_648), '010000000480000000');
  for (const wrong of [2_147_483_648, -2_147_483_649, 1.5, NaN, Infinity, '7', 7n]) {
    refused({ page_number: wrong }, /page_number: not an integer of 32 bits/);
  }
});

test('seal: an instant is its microseconds, and one without a zone is refused [ADR-005]', () => {
  const at = (value: unknown): string =>
    bytesOf({ occurred_at: value }).slice(2 + 42 + 42 + 4, 2 + 42 + 42 + 4 + 26);
  // 2026-12-26T03:04:05Z is 1,798,254,245 seconds, 0x66380b17d3340 microseconds.
  assert.equal(at('2026-12-26T03:04:05Z'), '01000000080' + '0066380b17d3340');
  for (const same of [
    { microseconds: 1_798_254_245_000_000n },
    '2026-12-26T03:04:05.0Z',
    '2026-12-26T03:04:05.000000+00:00',
    '2026-12-26T08:34:05+05:30',
    '2026-12-25T21:34:05-05:30',
  ]) {
    assert.equal(at(same), at('2026-12-26T03:04:05Z'));
  }
  assert.equal(at('2026-12-26T03:04:05.000001Z'), '01000000080' + '0066380b17d3341');
  assert.equal(at('2026-12-26T03:04:05.5Z'), at({ microseconds: 1_798_254_245_500_000n }));
  assert.equal(at('1970-01-01T00:00:00Z'), '01000000080000000000000000');
  assert.equal(at('1969-12-31T23:59:59.999999Z'), '0100000008ffffffffffffffff');
  assert.equal(at({ microseconds: 2n ** 63n - 1n }), '01000000087fffffffffffffff');
  assert.equal(at({ microseconds: -(2n ** 63n) }), '01000000088000000000000000');
  for (const wrong of [
    '2026-12-26T03:04:05',
    '2026-12-26T03:04:05.1234567Z',
    '2026-12-26T03:04:05.Z',
    '2026-12-26 03:04:05Z',
    '2026-12-26T03:04Z',
    '2026-12-26',
    '2026-02-29T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-12-26T24:00:00Z',
    '2026-12-26T23:59:60Z',
    '2026-12-26T03:04:05+24:00',
    '2026-12-26T03:04:05+05:60',
    '2026-12-26T03:04:05Z\n',
    '',
    { microseconds: 2n ** 63n },
    { microseconds: -(2n ** 63n) - 1n },
    { microseconds: 1 },
    { microseconds: 1n, nanoseconds: 1n },
    { microseconds: 1n, [Symbol('zone')]: 1 },
    Object.create({ microseconds: 1n }),
    hidden({}, 'microseconds', 1n),
    {},
    1,
    new Date(0),
  ]) {
    refused({ occurred_at: wrong }, /occurred_at: not an instant/);
  }
});

test('seal: an address has one form in bytes, however it is written [ADR-005]', () => {
  const four = '0100000006' + '04' + '20' + 'c0000211';
  assert.equal(encoded('source_address', '192.0.2.17'), four);
  assert.equal(encoded('source_address', '192.0.2.17/32'), four);
  assert.equal(encoded('source_address', '192.0.2.17/0'), '01000000060400c0000211');
  assert.equal(encoded('source_address', '192.0.2.17/24'), '01000000060418c0000211');
  const six = '0100000012' + '06' + '80' + '20010db8' + '00000000' + '00000000' + '00000007';
  for (const same of [
    '2001:db8::7',
    '2001:db8::7/128',
    '2001:DB8:0:0:0:0:0:7',
    '2001:0db8:0000:0000:0000:0000:0000:0007',
    '2001:db8::0.0.0.7',
  ]) {
    assert.equal(encoded('source_address', same), six, same);
  }
  assert.equal(encoded('source_address', '2001:db8::7/64'), six.replace('0680', '0640'));
  assert.equal(encoded('source_address', '::'), `01000000120680${'00'.repeat(16)}`);
  assert.equal(encoded('source_address', '::1'), `01000000120680${'00'.repeat(15)}01`);
  assert.equal(encoded('source_address', 'fe80::'), `01000000120680fe80${'00'.repeat(14)}`);
  assert.equal(
    encoded('source_address', '::ffff:192.0.2.17'),
    `01000000120680${'00'.repeat(10)}ffffc0000211`,
  );
  for (const wrong of [
    '',
    'fe80::1%eth0',
    '192.0.2',
    '192.0.2.17.1',
    '192.0.2.256',
    '192.0.2.017',
    '192.0.2.17/33',
    '192.0.2.17/',
    '192.0.2.17/08',
    '192.0.2.17/24/24',
    '192.0.2.17/-1',
    '192.0.2.17\n',
    '2001:db8::7/129',
    '2001:db8::7::',
    ':::',
    ':1::',
    '::1:',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:8:9',
    '1:2:3:4::5:6:7:8',
    '2001:db8::12345',
    '2001:db8::g',
    '::192.0.2.17:1',
    '192.0.2.17::',
    '::192.0.2.256',
    '1:2:3:4:5:6:7:192.0.2.17',
    7,
  ]) {
    refused({ source_address: wrong }, /source_address: not an address/);
  }
});

test('seal: the further values stand in the order of the bytes of their names [ADR-005]', () => {
  const names = ['a', 'aa', 'b', '\u00e9', '\uff5a', '\u{1f600}'];
  const inOrder = encoded('detail', Object.fromEntries(names.map((name) => [name, null])));
  assert.equal(
    inOrder,
    '010000002f' +
      '00000006' +
      '0000000161' +
      '00' +
      '000000026161' +
      '00' +
      '0000000162' +
      '00' +
      '00000002c3a9' +
      '00' +
      '00000003efbd9a' +
      '00' +
      '00000004f09f9880' +
      '00',
  );
  for (const order of [names.toReversed(), ['b', '\u{1f600}', 'a', '\uff5a', 'aa', '\u00e9']]) {
    const given = Object.fromEntries(order.map((name) => [name, null]));
    assert.equal(encoded('detail', given), inOrder);
  }

  // Each kind of value, by hand.
  const value = (one: unknown): string => encoded('detail', { a: one }).slice(10 + 8 + 10);
  assert.equal(value(null), '00');
  assert.equal(value(false), '01');
  assert.equal(value(true), '02');
  assert.equal(value(-1), '03ffffffffffffffff');
  assert.equal(value(-0), '030000000000000000');
  assert.equal(value(9_007_199_254_740_991), '03001fffffffffffff');
  assert.equal(value(-9_007_199_254_740_991), '03ffe0000000000001');
  assert.equal(value('a b'), '0400000003612062');
  assert.equal(value([]), '0500000000');
  assert.equal(value([null, 2, 'x']), '05000000030003000000000000000204' + '0000000178');
  assert.equal(encoded('detail', {}), '010000000400000000');
  // A name that means something to JavaScript is a name like another.
  assert.equal(
    encoded('detail', JSON.parse('{"__proto__": 1}')),
    '010000001a00000001000000095f5f70726f746f5f5f' + '030000000000000001',
  );

  for (const wrong of [1.5, 9_007_199_254_740_992, -9_007_199_254_740_992, NaN, Infinity]) {
    refused({ detail: { a: wrong } }, /detail: not a whole number/);
    refused({ detail: { a: [wrong] } }, /detail: not a whole number/);
  }
  for (const wrong of [undefined, 1n, { b: 1 }, new Date(0), [[]], [['a']], [{}], [undefined]]) {
    refused({ detail: { a: wrong } }, /detail: not a further value/);
  }
  const named = /detail: a name that is hidden or no text/;
  refused({ detail: { a: 1, [Symbol('b')]: 2 } }, named);
  refused({ detail: hidden({ a: 1 }, 'b', 2) }, named);
  for (const wrong of ['a', 7, [], [1], new Map([['a', 1]]), new Date(0)]) {
    refused({ detail: wrong }, /detail: not an object of further values/);
  }
});

test('seal: a column that is missing, unknown or empty against the table is refused [ADR-005]', () => {
  const without = (row: object, name: string): object =>
    Object.fromEntries(Object.entries(row).filter(([key]) => key !== name));
  for (const { name, required } of eventColumns) {
    const said = RegExp(`^TypeError: ${name}: `);
    assert.throws(() => eventBytes(without(event(), name) as AuditEvent, []), said);
    refused({ [name]: undefined }, said);
    if (required) refused({ [name]: null }, said);
  }
  const one = event({ part_count: 1 });
  for (const { name, required } of recordColumns) {
    const cut = without(record(1), name) as EventRecord;
    assert.throws(() => eventBytes(one, [cut]), /^TypeError: record 1/, name);
    if (required) {
      const empty = record(1, { [name]: null });
      assert.throws(() => eventBytes(one, [empty]), /^TypeError: record 1/, name);
    }
  }
  // A column that the list does not know is not passed over in silence.
  refused({ new_column: null }, /a field that is no column/);
  const extra = record(1, { event_id: uuid('01') });
  assert.throws(() => eventBytes(one, [extra]), /a field that is no column/);
  for (const change of [
    (row: object) => ({ ...row, [Symbol('tool')]: 1 }),
    (row: object) => hidden(row, 'new_column', 1),
    (row: object) => hidden(row, 'practice_id', null),
  ]) {
    const odd = change(event()) as AuditEvent;
    assert.throws(() => eventBytes(odd, []), /a field that is no column/);
    const oddRecord = change(record(1)) as EventRecord;
    assert.throws(() => eventBytes(one, [oddRecord]), /a field that is no column/);
  }
  // The records are a list, also when there are none.
  const noLists = ['', new Uint8Array(), new Set(), { length: 0 }] as unknown[];
  for (const wrong of noLists as EventRecord[][]) {
    assert.throws(() => eventBytes(event(), wrong), /^TypeError: records: not a list$/);
  }
});

test('seal: an event of 10,000 records is encoded in under a second [ADR-005]', () => {
  const rows = Array.from({ length: 10_000 }, (_, index) =>
    record(index + 1, { practice_id: uuid('a1'), patient_identifier: uuid('32') }),
  );
  const given = event({ part_count: rows.length });
  // The work of this process is measured, not the clock: on a busy machine the process waits
  // its turn, and that is no slowness of the encoding.
  const start = process.cpuUsage();
  const bytes = eventBytes(given, rows);
  const spent = process.cpuUsage(start);
  assert.ok((spent.user + spent.system) / 1000 < 1000);
  // Per row: a number (9 bytes), four identifiers (21 each) and `role` (9).
  assert.equal(bytes.byteLength - eventBytes(event(), []).byteLength, 10_000 * (9 + 4 * 21 + 9));
});
