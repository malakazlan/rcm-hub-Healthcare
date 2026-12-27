import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readBundle } from './bundle.ts';
import { bytes, changed, contentHash, federal, sha256, type File } from './test-support/bundles.ts';

const refused = (file: Uint8Array): string => {
  const read = readBundle(file);
  assert.ok(!read.ok, 'it was taken');
  return `${read.place}: ${read.rule}`;
};
const without = (key: string, held: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(held).filter(([name]) => name !== key));

test('bundle: the test bundle is read, and its hash is that of the version it will be [ADR-049]', () => {
  const read = readBundle(bytes(federal()));
  assert.ok(read.ok);
  const { bundle } = read;
  assert.deepEqual(
    { ...bundle, lists: bundle.lists.map(({ year, days }) => [year, days.length]) },
    {
      table: 'holiday_list',
      version: 1,
      owner: '0193a000-0000-7000-8000-000000000001',
      source: 'An invented note on the list of federal holidays, 27 December 2026',
      appliesFrom: '2027-01-01',
      coversFrom: '2027-01-01',
      coversTo: '2029-12-31',
      lists: [
        [2027, 11],
        [2028, 11],
        [2029, 11],
      ],
    },
  );
  assert.equal(
    bundle.lists.flatMap(({ days }) => days).filter((day) => day.startsWith('2027')).length,
    12,
  );
  assert.equal(read.sha256, '2cdc27e716d00377fe6992173ba7ae93422231181f3b60d6fafedecd061bfa4a');
});

test('bundle: the hash of a version, against a text written by hand [ADR-049]', () => {
  const lists = [
    { year: 2028, item_key: 'year_2028', days: ['2028-02-29', '2027-12-31'] },
    { year: 2027, item_key: 'year_2027', days: ['2027-07-05', '2027-01-01'] },
  ];
  const content =
    'list 2027 year_2027\nday 2027-01-01\nday 2027-07-05\nlist 2028 year_2028\nday 2027-12-31\nday 2028-02-29\n';
  const file = {
    manifest: {
      table: 'holiday_list',
      version: 7,
      owner: '0193a000-0000-7000-8000-000000000001',
      source: '祝\n日',
      applies_from: '2027-01-01',
      covers_from: '2027-01-01',
      covers_to: '2028-12-31',
      sha256: sha256(content),
    },
    content: { lists },
  };
  const read = readBundle(bytes(file));
  assert.ok(read.ok);
  // The number that the function of the database is tested against too.
  assert.equal(read.sha256, 'd1175aa3aeeec8c63ac8ae8d030209442642a9277f5ed8391b7db7c1d71d4783');
  // In the order of the hash, whatever the order of the file.
  assert.deepEqual(read.bundle.lists, [
    { year: 2027, itemKey: 'year_2027', days: ['2027-01-01', '2027-07-05'] },
    { year: 2028, itemKey: 'year_2028', days: ['2027-12-31', '2028-02-29'] },
  ]);
  const everyDay = readBundle(
    bytes({ ...file, manifest: { ...file.manifest, covers_from: null, covers_to: null } }),
  );
  assert.ok(everyDay.ok);
  assert.equal(
    everyDay.sha256,
    sha256(
      `operator table version 1\ntable holiday_list\nversion 7\nowner 0193a000-0000-7000-8000-000000000001\nsource 7:祝\n日\napplies_from 2027-01-01\ncovers_from -\ncovers_to -\n${content}`,
    ),
  );
});

test('bundle: a content that its manifest does not name is refused [ADR-049]', () => {
  const file = federal();
  file.content.lists[0]?.days.pop();
  assert.equal(refused(bytes(file)), 'manifest.sha256: is not the SHA-256 of the content');
  assert.equal(
    refused(bytes({ ...federal(), manifest: { ...federal().manifest, sha256: '0'.repeat(64) } })),
    'manifest.sha256: is not the SHA-256 of the content',
  );
});

test('bundle: what is no JSON document of at most 3 MB is refused [FR-P6-057]', () => {
  const text = JSON.stringify(federal());
  const padded = (size: number): Uint8Array => new TextEncoder().encode(text.padEnd(size));
  assert.ok(readBundle(padded(3_000_000)).ok);
  assert.equal(refused(padded(3_000_001)), 'bundle: is larger than 3 MB');
  assert.equal(refused(new TextEncoder().encode(text.slice(1))), 'bundle: is not JSON');
  assert.equal(refused(new Uint8Array()), 'bundle: is not JSON');
  assert.equal(refused(Uint8Array.of(0x22, 0xff, 0x22)), 'bundle: is not text in UTF-8');
});

test('bundle: an object that names a field twice is refused, whichever value would count [ADR-049]', () => {
  const text = JSON.stringify(federal());
  const encoded = (value: string): Uint8Array => new TextEncoder().encode(value);
  const twice = 'names a field twice';
  const said = (from: string, to: string): string => {
    assert.ok(text.includes(from), from);
    return refused(encoded(text.replace(from, to)));
  };
  assert.equal(said('"year":2028,', '"days":[],"year":2028,'), `content.lists[1]: ${twice}`);
  assert.equal(said('"version":1,', '"version":1,"version":1,'), `manifest: ${twice}`);
  assert.equal(said('{"manifest":', '{"manifest":{},"manifest":'), `bundle: ${twice}`);
  assert.equal(said('{"lists":', '{"lists":[],"lists":'), `content: ${twice}`);
  // One name in two spellings.
  assert.equal(refused(encoded('{"a":1,"\\u0061":2}')), `bundle: ${twice}`);
  assert.equal(said('"version":1,', '"version":1 , "\\u0076ersion" : 1,'), `manifest: ${twice}`);
  // In an object that is not known, whose name is not repeated.
  assert.equal(
    refused(encoded('{"manifest":{"a word":[1,{"b":1,"b":2}]}}')),
    `manifest.?[1]: ${twice}`,
  );
  assert.equal(refused(encoded('[{"b":1,"b":2}]')), `[0]: ${twice}`);
  // Only the words of a value, with every mark that could end it too early.
  const source = 'It says "version": 1, "version": 1, {"a": 1, "a": 1} \\" and ends with \\';
  const file = federal();
  const read = readBundle(bytes({ ...file, manifest: { ...file.manifest, source } }));
  assert.ok(read.ok);
  assert.equal(read.bundle.source, source);
  // The names of a value and of the next object are not taken for each other's.
  assert.equal(
    refused(encoded('{"manifest":"manifest","content":["content","content"]}')),
    'manifest: is not an object',
  );
});

test('bundle: a file nested deeper than any bundle is refused [ADR-049]', () => {
  const nested = (depth: number): Uint8Array =>
    new TextEncoder().encode('['.repeat(depth) + ']'.repeat(depth));
  assert.equal(refused(nested(8)), 'bundle: is not an object');
  assert.equal(refused(nested(9)), 'bundle: is nested too deeply');
  assert.equal(refused(nested(1_000_000)), 'bundle: is nested too deeply');
});

test('bundle: a field too many, too few or of another type is refused [FR-P6-057]', () => {
  const unknown = 'holds a field that is not known';
  const base = federal();
  for (const value of [null, 1, 'text', []]) {
    assert.equal(refused(bytes(value)), 'bundle: is not an object');
    assert.equal(refused(bytes({ ...base, manifest: value })), 'manifest: is not an object');
    assert.equal(refused(bytes({ ...base, content: value })), 'content: is not an object');
    assert.equal(
      refused(bytes({ ...base, content: { lists: [value] } })),
      'content.lists[0]: is not an object',
    );
  }
  assert.equal(refused(bytes({ ...base, more: 1 })), `bundle: ${unknown}`);
  assert.equal(refused(bytes(without('content', base))), 'bundle.content: is missing');
  assert.equal(refused(bytes(without('manifest', base))), 'bundle.manifest: is missing');
  assert.equal(
    refused(bytes({ ...base, manifest: { ...base.manifest, prepared_by: 'x' } })),
    `manifest: ${unknown}`,
  );
  assert.equal(
    refused(new TextEncoder().encode('{"__proto__": {}, "manifest": {}, "content": {}}')),
    `bundle: ${unknown}`,
  );
  for (const key of Object.keys(base.manifest)) {
    assert.equal(
      refused(bytes({ ...base, manifest: without(key, base.manifest) })),
      `manifest.${key}: is missing`,
    );
  }
  assert.equal(refused(bytes({ ...base, content: {} })), 'content.lists: is missing');
  // The content of another table under the name of this one.
  assert.equal(
    refused(bytes({ ...base, content: { ...base.content, codes: [] } })),
    `content: ${unknown}`,
  );
  const [first] = base.content.lists;
  assert.ok(first);
  for (const key of ['year', 'item_key', 'days']) {
    assert.equal(
      refused(bytes({ ...base, content: { lists: [first, without(key, first)] } })),
      `content.lists[1].${key}: is missing`,
    );
  }
  assert.equal(
    refused(bytes({ ...base, content: { lists: [{ ...first, name: 'x' }] } })),
    `content.lists[0]: ${unknown}`,
  );
  assert.equal(refused(bytes({ ...base, content: { lists: {} } })), 'content.lists: is not a list');
  assert.equal(
    refused(bytes({ ...base, content: { lists: [{ ...first, days: '2027-01-01' }] } })),
    'content.lists[0].days: is not a list',
  );
});

test('bundle: every field of the manifest keeps its rule [FR-P6-057]', () => {
  const day = 'is not a day as YYYY-MM-DD';
  const version = 'is not a whole number from 1 to 1000000';
  const source = 'is not a text of 1 to 1000 characters';
  const identifier = 'is not an identifier in small letters';
  const wrong: [string, unknown, string][] = [
    ['table', 'code_list', 'names no table that is read here'],
    ['table', 1, 'names no table that is read here'],
    ['version', 0, version],
    ['version', -1, version],
    ['version', 1.5, version],
    ['version', 1_000_001, version],
    ['version', '1', version],
    ['version', null, version],
    ['owner', 'A Person', identifier],
    ['owner', '0193A000-0000-7000-8000-000000000001', identifier],
    ['owner', null, identifier],
    ['owner', ' 0193a000-0000-7000-8000-000000000001', identifier],
    ['source', '', source],
    ['source', ' \n', source],
    ['source', 5, source],
    ['source', '祝'.repeat(1001), source],
    ['source', 'a\u0000b', source],
    ['source', 'a\ud800b', source],
    ['applies_from', null, day],
    ['applies_from', '2027-1-1', day],
    ['applies_from', 20270101, day],
    ['covers_from', '01/01/2027', day],
    ['covers_to', '2029-02-29', 'is not a real date'],
    ['covers_from', null, 'is empty, and covers_to is not'],
    ['covers_to', null, 'is empty, and covers_from is not'],
    ['covers_to', '2026-12-31', 'is before covers_from'],
    ['sha256', null, 'is not the SHA-256 of the content'],
    ['sha256', '', 'is not the SHA-256 of the content'],
  ];
  for (const [field, value, rule] of wrong) {
    const file = federal();
    assert.equal(
      refused(bytes({ ...file, manifest: { ...file.manifest, [field]: value } })),
      `manifest.${field}: ${rule}`,
      JSON.stringify([field, value]),
    );
  }
  for (const [field, value] of [
    ['version', 1_000_000],
    ['source', '𝟙'.repeat(1000)],
    ['covers_to', '2027-01-01'],
  ] as const) {
    const file = federal();
    assert.ok(
      readBundle(bytes({ ...file, manifest: { ...file.manifest, [field]: value } })).ok,
      field,
    );
  }
});

const list = (file: File, index = 0): File['content']['lists'][number] => {
  const found = file.content.lists[index];
  assert.ok(found);
  return found;
};
/** What is said of a bundle whose first list has these days. */
const ofDays = (days: unknown[]): string =>
  refused(
    changed((file) => {
      list(file).days = days as string[];
    }),
  );

test('bundle: a day is a real date, once in its list, of its year or the day before it [FR-B11-072]', () => {
  const place = 'content.lists[0].days[1]';
  const form = 'is not a day as YYYY-MM-DD';
  const real = 'is not a real date';
  const year = 'is not a day of the year of its list, nor the one before it';
  const wrong: [unknown, string][] = [
    ['2027-7-5', form],
    ['2027-07-05T00:00:00Z', form],
    ['2027-07-05\n', form],
    ['0000-07-05', form],
    ['tomorrow', form],
    [20270705, form],
    [null, form],
    ['2027-02-29', real],
    ['2027-02-30', real],
    ['2027-13-01', real],
    ['2027-00-10', real],
    ['2027-04-31', real],
    ['2027-01-01', 'is there twice'],
    ['2028-01-01', year],
    ['2026-12-30', year],
    ['2025-12-31', year],
    ['2027-12-32', real],
  ];
  for (const [day, rule] of wrong) {
    assert.equal(ofDays(['2027-01-01', day]), `${place}: ${rule}`, String(day));
  }
  // 29 February of a leap year, and the first and the last day a list may hold.
  const read = readBundle(
    changed((file) => {
      list(file).days = ['2026-12-31', '2027-01-01', '2027-12-31'];
      list(file, 1).days = ['2028-02-29'];
    }),
  );
  assert.ok(read.ok);
});

test('bundle: at most 20 years and 40 days a year, and none that says nothing [ST-B11-09]', () => {
  const days = (count: number): string[] =>
    Array.from({ length: count }, (_, n) =>
      new Date(Date.UTC(2027, 0, 1 + n)).toISOString().slice(0, 10),
    );
  assert.equal(ofDays(days(41)), 'content.lists[0].days: holds more than 40 days');
  assert.ok(
    readBundle(
      changed((file) => {
        list(file).days = days(40);
      }),
    ).ok,
  );
  // An empty list would say that its year has no holiday.
  assert.equal(ofDays([]), 'content.lists[0].days: holds no day');
  const years = (count: number): Uint8Array =>
    changed((file) => {
      file.content.lists = Array.from({ length: count }, (_, n) => ({
        year: 2027 + n,
        item_key: `year_${String(2027 + n)}`,
        days: [`${String(2027 + n)}-07-04`],
      }));
    });
  assert.ok(readBundle(years(20)).ok);
  assert.equal(refused(years(21)), 'content.lists: holds more than 20 years');
  assert.equal(refused(years(0)), 'content.lists: holds no year');
});

test('bundle: a year and a key are each there once [FR-P6-057]', () => {
  const year = 'is not a year from 2000 to 2100';
  const key = 'is not of small letters, digits, dots, hyphens and underscores, at most 120';
  const of = (change: (one: File['content']['lists'][number]) => void): Uint8Array =>
    changed((file) => {
      change(list(file, 1));
    });
  for (const [value, rule] of [
    [1999, year],
    [2101, year],
    [2028.5, year],
    ['2028', year],
    [null, year],
    [2027, 'is there twice'],
  ] as const) {
    assert.equal(
      refused(
        of((one) => {
          one.year = value as number;
          // Of the year it names, so that only the year is wrong.
          one.days = [`${String(value)}-07-04`];
        }),
      ),
      `content.lists[1].year: ${rule}`,
      String(value),
    );
  }
  for (const [value, rule] of [
    ['', key],
    ['a'.repeat(121), key],
    ['Federal', key],
    ['a b', key],
    ['a\n', key],
    ['_a', key],
    [5, key],
    ['federal_2027', 'is there twice'],
  ] as const) {
    assert.equal(
      refused(
        of((one) => {
          one.item_key = value as string;
        }),
      ),
      `content.lists[1].item_key: ${rule}`,
      JSON.stringify(value),
    );
  }
  assert.ok(
    readBundle(
      of((one) => {
        one.item_key = 'a'.repeat(120);
      }),
    ).ok,
  );
});

test('bundle: a refusal never repeats what the file holds [ADR-049]', () => {
  const secret = 'words-of-the-file';
  const base = federal();
  const files = [
    new TextEncoder().encode(`{"${secret}": `),
    bytes({ ...base, [secret]: 1 }),
    ...Object.keys(base.manifest).map((key) =>
      bytes({ ...base, manifest: { ...base.manifest, [key]: secret + '\ud800' } }),
    ),
    bytes({ ...base, content: { lists: [{ [secret]: 1 }] } }),
    changed((file) => {
      list(file).days = [secret];
    }),
    changed((file) => {
      list(file).item_key = `${secret} `;
    }),
  ];
  for (const file of files) assert.ok(!refused(file).includes(secret));
});

test('bundle: contentHash of the tests is the one stated in the test bundle', () => {
  assert.equal(contentHash(federal().content.lists), federal().manifest.sha256);
});
