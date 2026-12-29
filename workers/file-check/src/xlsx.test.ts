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
      [{ 'xl/_rels/workbook.xml.rels': link('TargetMode="&#x45;xternal"') }, 'xlsx_external_link'],
      [{ 'xl/externalLinks/externalLink1.xml': '<x/>' }, 'xlsx_external_link'],
      [{ 'xl/connections.xml': '<x/>' }, 'xlsx_external_link'],
      [{ [contentTypes]: '<x y="application/x.macro&#69;nabled.main+xml"/>' }, 'xlsx_macro'],
      [{ [contentTypes]: '<x y="application/x.macro&#x45;nabled.main+xml"/>' }, 'xlsx_macro'],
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

const kinds = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
const web = 'Target="https://example.test/?a=1&amp;b=2" TargetMode="External"';
const related = (text: string, name = 'Relationship'): string =>
  `<Relationships><${name} Id="r1" ${text}/></Relationships>`;
const ofRelations = (text: string): Promise<string> =>
  verdict(xlsx({ 'xl/worksheets/_rels/sheet1.xml.rels': text }));

test('check: a workbook that names a page of the web is accepted, and one that takes data from elsewhere is refused [SR-P4-011]', async () => {
  const accepted = [
    related(`Type="${kinds}hyperlink" ${web}`),
    related(`TargetMode='External' Target='a>b' Type='${kinds}hyperlink'`),
    related(`Type="${kinds}hyperlink" ${web}`, 'r:Relationship'),
    related(`Type="http://purl.oclc.org/ooxml/officeDocument/relationships/hyperlink" ${web}`),
    related(`Type="${kinds}worksheet" Target="sheet1.xml"`),
    // Wherever the end of a piece cuts it.
    ...[1, 20, 60, 100, 150, 200].map(
      (cut) => filler(65_536 - cut) + related(`Type="${kinds}hyperlink" ${web}`),
    ),
  ];
  for (const text of accepted) assert.equal(await ofRelations(text), 'accepted xlsx', text);

  const refused = [
    ...['externalLink', 'externalLinkPath', 'oleObject', 'connections', 'queryTable', 'image'].map(
      (kind) => related(`Type="${kinds}${kind}" ${web}`),
    ),
    // These take data from elsewhere, or hold a program, through a part of the file.
    ...['externalLink', 'oleObject', 'connections', 'queryTable'].map((kind) =>
      related(`Type="${kinds}${kind}" Target="x.xml"`),
    ),
    related(
      `Type="http://schemas.microsoft.com/office/2006/relationships/xlExternalLinkPath/xlPathMissing" ${web}`,
    ),
    related(web),
    related(`Type="${kinds}image" TargetMode="x"`),
    related(`Type="${kinds}oleO&#98;ject" Target="x.bin"`),
    // The word stands in another place than the kind.
    related(`Type="${kinds}image" Target=" Type='${kinds}hyperlink'" TargetMode="External"`),
    related(`Type="${kinds}hyperlink" Type="${kinds}image" ${web}`),
    related(`Type="${kinds}hyperlink/oleObject" ${web}`),
    `<x Type="${kinds}hyperlink" ${web}/>`,
    // Too long to be read as one, and one that never ends.
    related(`Type="${kinds}hyperlink" Target="${filler(200_000)}" TargetMode="External"`),
    `<Relationship Type="${kinds}hyperlink" ${web}`,
    related(`Type="${kinds}oleObject" Target="${filler(200_000)}"`),
    related(`Target="${filler(200_000)}" Type="${kinds}oleO&#98;ject"`),
  ];
  for (const text of refused) {
    assert.equal(await ofRelations(text), 'xlsx_external_link', text.slice(0, 300));
  }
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
