import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { filler, xlsx, zip } from '../test-support/build.ts';
import { checked, verdict } from '../test-support/run.ts';

const contentTypes = '[Content_Types].xml';

test('check: a workbook is accepted and none of its parts is written [FR-P4-002]', async () => {
  const bytes = xlsx({ 'xl/media/image1.png': Buffer.from([0x89, 0, 1, 2]) });
  const { answer, files } = await checked(bytes);
  assert.deepEqual(answer, { version: 1, outcome: 'accepted', kind: 'xlsx', size: bytes.length });
  assert.deepEqual(files, {});
});

test('check: an XLSX with a macro part, with a DOCTYPE and with an external entity is refused, and no request leaves [SR-P4-011]', async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/a.dtd`;
    const link = (mode: string): string =>
      `<Relationships><Relationship Id="r1" Target="${url}" ${mode}/></Relationships>`;
    const inTwoBytes = (text: string): Buffer => Buffer.from(`\ufeff${text}`, 'utf16le');
    // The words stand across the end of the first piece in which a part is unpacked.
    const far = (word: string): string => `${filler(65_536 - 5)}${word}`;
    const spaces = ' '.repeat(300);
    const cases: [Record<string, string | Buffer>, string][] = [
      [{ 'xl/vbaProject.bin': 'x' }, 'xlsx_macro'],
      [{ 'xl/VBAPROJECT.BIN': 'x' }, 'xlsx_macro'],
      [
        { [contentTypes]: '<x y="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/>' },
        'xlsx_macro',
      ],
      [{ [contentTypes]: '<x y="application/vnd.ms-office.vbaProject"/>' }, 'xlsx_macro'],
      [{ 'xl/workbook.xml': `<!DOCTYPE x SYSTEM "${url}"><x/>` }, 'xlsx_doctype'],
      [{ 'xl/workbook.xml': far(`<!DOCTYPE x SYSTEM "${url}">`) }, 'xlsx_doctype'],
      [{ 'xl/_rels/a.rels': far(link(`TargetMode=${spaces}"External"`)) }, 'xlsx_external_link'],
      [{ 'xl/other.xml': inTwoBytes(`<!DOCTYPE x SYSTEM "${url}"><x/>`) }, 'xlsx_doctype'],
      [{ 'xl/workbook.xml': `<!ENTITY x SYSTEM "${url}">` }, 'xlsx_external_entity'],
      [
        { 'xl/workbook.xml': `<!DOCTYPE x [<!ENTITY y SYSTEM "${url}">]><x>&y;</x>` },
        'xlsx_external_entity',
      ],
      [{ 'xl/_rels/workbook.xml.rels': link('TargetMode="External"') }, 'xlsx_external_link'],
      [{ 'xl/_rels/workbook.xml.rels': link("TargetMode = 'External'") }, 'xlsx_external_link'],
      [{ 'xl/_rels/workbook.xml.rels': link('TargetMode="Ext&#101;rnal"') }, 'xlsx_external_link'],
      [{ 'xl/externalLinks/externalLink1.xml': '<x/>' }, 'xlsx_external_link'],
    ];
    for (const [parts, expected] of cases) {
      assert.equal(await verdict(xlsx(parts)), expected, Object.keys(parts).join());
    }
    const inside = link('TargetMode="Internal"');
    assert.equal(await verdict(xlsx({ 'xl/_rels/a.rels': inside })), 'accepted xlsx');
    // Wherever the piece ends in it, the allowed word is not taken for another.
    for (let cut = 0; cut < 24; cut += 1) {
      const text = `${filler(65_536 - cut)}TargetMode="Internal" and more`;
      assert.equal(await verdict(xlsx({ 'xl/a.rels': text })), 'accepted xlsx', String(cut));
    }
  } finally {
    server.close();
  }
  assert.deepEqual(requests, []);
});

test('check: a workbook protected by a password is refused as that [FR-P4-002]', async () => {
  // It is another container, and it names the stream of the packed workbook.
  const container = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const named = Buffer.from('EncryptedPackage', 'utf16le');
  const old = Buffer.concat([container, Buffer.alloc(600)]);
  assert.equal(await verdict(Buffer.concat([old, named])), 'password_protected');
  assert.equal(await verdict(old), 'not_a_kind');
});

test('check: without its two main parts a workbook is an archive of no kind [FR-P4-002]', async () => {
  assert.equal(await verdict(xlsx({ [contentTypes]: null })), 'not_a_kind');
  assert.equal(await verdict(xlsx({ 'xl/workbook.xml': null })), 'not_a_kind');
});

test('check: the parts of a workbook are held to the rules of an archive [SR-P4-010]', async () => {
  const main = [
    { name: contentTypes, data: '<x/>' },
    { name: 'xl/workbook.xml', data: '<x/>' },
  ];
  const cases = [
    [{ name: '../x.xml', data: '<x/>' }, 'archive_path_leaves'],
    [{ name: 'x.xml', data: '<x/>', flags: 1 }, 'archive_encrypted'],
    [{ name: 'x.xml', data: '<x/>', crc: 1 }, 'broken'],
    [{ name: 'x.xml', data: '<x/>' }, 'accepted xlsx'],
  ] as const;
  for (const [part, expected] of cases) {
    assert.equal(await verdict(zip([...main, part])), expected);
  }
});
