import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { signatureProblems } from './test-support/check-signatures.ts';
import { canaryBytes, scanner, testSignature } from './index.ts';
import { limitProblems } from './test-support/configuration.ts';
import { deployed, pins, run, startScanner, type TestScanner } from './test-support/container.ts';
import { startFakeScanner } from './test-support/fake-scanner.ts';
import { pdf } from './test-support/pdf.ts';
import { zip } from './test-support/zip.ts';

const { marker } = testSignature;
const found = { outcome: 'found', name: 'RcmHub.TestSignature' };
const clean = { outcome: 'clean' };
const invented = Uint8Array.from({ length: 1000 }, (_, at) => (at * 17 + 3) % 249);

const containers: string[] = [];

after(async () => {
  assert.ok(containers.length > 0);
  const there = await run(['container', 'ls', '--all', '--format={{.Names}}']);
  assert.deepEqual(
    containers.filter((name) => there.includes(name)),
    [],
    'a container is still there',
  );
});

async function started(t: TestContext, signatures?: string): Promise<TestScanner> {
  const container = await startScanner(t, signatures === undefined ? {} : { signatures });
  containers.push(container.container());
  return container;
}

async function folderOf(t: TestContext): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'rcm-scan-files-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

/** A stream of `size` invented bytes that no one holds whole, with the mark at one place. */
async function* streamWithMarker(
  size: number,
  markerAt: number,
  mark: Uint8Array = marker,
): AsyncGenerator<Uint8Array> {
  const block = Uint8Array.from({ length: 1_000_000 }, (_, at) => (at * 13 + (at >> 8)) % 247);
  for (let at = 0; at < size; at += block.length) {
    const piece = block.slice(0, Math.min(block.length, size - at));
    // The mark may lie across two pieces.
    mark.forEach((byte, index) => {
      const place = markerAt + index - at;
      if (place >= 0 && place < piece.length) piece[place] = byte;
    });
    yield await Promise.resolve(piece);
  }
}

test('scanner: a stream holding our test signature answers found with its name, and a clean one answers clean [FR-P4-004]', async (t) => {
  const client = scanner(await started(t));
  assert.deepEqual(await client.ping(), { ok: true, version: '1.4.7' });
  assert.equal(pins.clamav.version, '1.4.7');
  assert.deepEqual(await client.scan(invented, invented.length), clean);
  assert.deepEqual(await client.scan(new Uint8Array(0), 0), clean);
  assert.deepEqual(await client.scan(canaryBytes, canaryBytes.length), found);
  const shifted = Uint8Array.from([0x41, ...marker]);
  assert.deepEqual(await client.scan(shifted, shifted.length), found);

  // Two at once are two connections, and each has its own answer.
  assert.deepEqual(
    await Promise.all([
      client.scan(canaryBytes, canaryBytes.length),
      client.scan(invented, invented.length),
    ]),
    [found, clean],
  );
});

test("scanner: a stream over the scanner's limit, a heuristic finding and an encrypted archive answer refused, never clean [FR-P4-035]", async (t) => {
  const client = scanner(await started(t));
  const scanned = (bytes: Uint8Array) => client.scan(bytes, bytes.length);
  const refused = (reason: string) => ({ outcome: 'refused', reason });
  assert.deepEqual(await scanned(zip(3)), clean);
  assert.deepEqual(await scanned(zip(25_100)), refused('over_limit'));
  assert.deepEqual(await scanned(zip(3, { isEncrypted: true })), refused('encrypted'));

  // No bytes of ours make the scanner in the container say this one.
  const { socket } = await startFakeScanner(t, {
    whole: (connection) => connection.socket.write('stream: Heuristics.Broken.Executable FOUND\0'),
  });
  const heuristic = scanner({ socket, databaseDirectory: tmpdir() });
  assert.deepEqual(await heuristic.scan(invented, invented.length), refused('heuristic'));
});

test("scanner: the configuration file's limits are each above Table 2, and a 200 MB stream with the signature at its end is found [SR-P4-008]", async (t) => {
  assert.deepEqual(limitProblems(await readFile(join(deployed, 'clamd.conf'), 'utf8')), []);
  const client = scanner(await started(t));
  // 200 MB, the limit of a file in Table 2.
  const size = 209_715_200;
  for (const markerAt of [1, size / 2, size - marker.length]) {
    const answer = await client.scan(streamWithMarker(size, markerAt), size);
    assert.deepEqual(answer, found, `the marker at ${String(markerAt)}`);
  }
});

test('scanner: a signature with a regular expression is found in a file of any size up to the limit [SR-P4-008]', async (t) => {
  const folder = await folderOf(t);
  // Another signature than the marker: words, then four figures that only the expression reads.
  const words = 'INVENTED-WORDS-BEFORE-FIGURES-';
  const signature = `RcmHub.Expression;Engine:81-255,Target:0;0&1;${Buffer.from(words).toString('hex')};0/FIGURES-[0-9]{4}/\n`;
  await writeFile(join(folder, 'expression.ldb'), signature);
  const sum = createHash('sha256').update(signature).digest('hex');
  await writeFile(join(folder, 'expression.ldb.sha256'), `${sum}  expression.ldb\n`);
  const client = scanner(await started(t, folder));
  const mark = new TextEncoder().encode(`${words}2718`);
  const wrong = new TextEncoder().encode(`${words}none`);
  assert.deepEqual(await client.scan(wrong, wrong.length), clean);
  // The scanner's own limit is 100 MB, and over it it says nothing.
  for (const size of [99 * 1_048_576, 101 * 1_048_576, 209_715_200]) {
    assert.deepEqual(
      await client.scan(streamWithMarker(size, size - mark.length, mark), size),
      { outcome: 'found', name: 'RcmHub.Expression' },
      `${String(size)} bytes`,
    );
  }
});

test('scanner: the marker is found in a compressed stream of a PDF and in a compressed entry of an archive [FR-P4-004]', async (t) => {
  const client = scanner(await started(t));
  const words = Buffer.from(marker).toString();
  const files = {
    'a page': pdf(3, (page) => (page === 1 ? words : 'invented text')),
    'an entry': zip(3, { lastWords: words }),
  };
  for (const [what, bytes] of Object.entries(files)) {
    assert.equal(Buffer.from(bytes).includes(words), false, `${what}: the marker is in the open`);
    assert.deepEqual(await client.scan(bytes, bytes.length), found, what);
  }
});

test('scanner: a PDF of as many pages as Table 2 allows is read whole, to the stream of its last page [SR-P4-008]', async (t) => {
  const client = scanner(await started(t));
  const words = Buffer.from(marker).toString();
  const invent = (page: number) => `invented text of page ${String(page)}`;
  const good = pdf(2000, invent);
  assert.deepEqual(await client.scan(good, good.length), clean);
  const bad = pdf(2000, (page) => (page === 1999 ? words : invent(page)));
  assert.equal(Buffer.from(bad).includes(words), false);
  assert.deepEqual(await client.scan(bad, bad.length), found);
});

test('scanner: a configuration with a limit that is too low, no alert or a network socket is refused [SR-P4-008]', async (t) => {
  const folder = await folderOf(t);
  const text = await readFile(join(deployed, 'clamd.conf'), 'utf8');
  const problemsOf = async (change: (text: string) => string): Promise<string[]> => {
    const copy = join(folder, 'clamd.conf');
    await writeFile(copy, change(text));
    return limitProblems(await readFile(copy, 'utf8'));
  };
  const line = (name: string, value: string) => (whole: string) =>
    whole.replace(new RegExp(`^${name} .*$`, 'm'), `${name} ${value}`);
  assert.deepEqual(await problemsOf((whole) => `# a remark\n  # another\n\n${whole}`), []);
  const cases: [change: (text: string) => string, problem: string][] = [
    [line('StreamMaxLength', '100M'), 'StreamMaxLength must be over 209715200'],
    // Exactly the limit is not above it.
    [line('StreamMaxLength', '200M'), 'StreamMaxLength must be over 209715200'],
    [line('MaxFileSize', '209715200'), 'MaxFileSize must be over 209715200'],
    [line('MaxScanSize', '2200M'), 'MaxScanSize must be over 2357198848'],
    [line('MaxScanSize', '2357198848'), 'MaxScanSize must be over 2357198848'],
    // Ten for each page: the scanner counts each stream of a PDF as a file.
    [line('MaxFiles', '20000'), 'MaxFiles must be over 20000'],
    [line('PCREMaxFileSize', '100M'), 'PCREMaxFileSize must be over 209715200'],
    // To the scanner 0 is no limit. Here it is over nothing.
    [line('PCREMaxFileSize', '0'), 'PCREMaxFileSize must be over 209715200'],
    [(whole) => whole.replace(/^PCREMaxFileSize .*\n/m, ''), 'PCREMaxFileSize must be stated once'],
    [line('MaxHTMLNormalize', '40M'), 'MaxHTMLNormalize must be over 209715200'],
    [line('MaxHTMLNoTags', '8M'), 'MaxHTMLNoTags must be over 209715200'],
    [line('MaxScriptNormalize', '20M'), 'MaxScriptNormalize must be over 209715200'],
    [line('MaxEmbeddedPE', '40M'), 'MaxEmbeddedPE must be over 209715200'],
    [line('MaxRecursion', '2'), 'MaxRecursion must be over 2'],
    [line('MaxFiles', 'many'), 'MaxFiles must be over 20000'],
    [(whole) => whole.replace(/^MaxFileSize .*\n/m, ''), 'MaxFileSize must be stated once'],
    [(whole) => `${whole}MaxFileSize 1M\n`, 'MaxFileSize must be stated once'],
    [line('AlertExceedsMax', 'no'), 'AlertExceedsMax must be yes'],
    [line('AlertEncrypted', 'no'), 'AlertEncrypted must be yes'],
    [(whole) => whole.replace(/^LocalSocket .*\n/m, ''), 'LocalSocket must be stated once'],
    [(whole) => `${whole}TCPSocket 3310\n`, 'TCPSocket must not be there'],
    [(whole) => `${whole}TCPAddr 127.0.0.1\n`, 'TCPAddr must not be there'],
    // The scanner reads an indented line as any other.
    [(whole) => `  TCPSocket 3310\n${whole}`, 'TCPSocket must not be there'],
    [(whole) => `\tMaxFileSize 1M\n${whole}`, 'MaxFileSize must be stated once'],
    [(whole) => `${whole}"MaxFileSize" 1M\n`, 'line 22 is neither an option nor a remark'],
    [(whole) => `${whole}Example\n`, 'line 22 is neither an option nor a remark'],
  ];
  for (const [change, problem] of cases) assert.deepEqual(await problemsOf(change), [problem]);
});

test('scanner: the database directory holds our signature files and their checksums, and a file whose checksum differs is not loaded [SR-P4-012]', async (t) => {
  const signatures = join(deployed, 'signatures');
  assert.deepEqual(signatureProblems(signatures), []);
  const text = await readFile(join(signatures, 'rcm.ndb'), 'utf8');
  assert.equal(text, `RcmHub.TestSignature:0:*:${Buffer.from(marker).toString('hex')}\n`);

  const copy = join(await folderOf(t), 'signatures');
  await cp(signatures, copy, { recursive: true });
  assert.deepEqual(signatureProblems(copy), []);
  await writeFile(join(copy, 'rcm.ndb'), text.replace('524', '525'));
  assert.deepEqual(signatureProblems(copy), ['rcm.ndb is not what its checksum says']);
  await assert.rejects(startScanner(t, { signatures: copy }), /rcm\.ndb is not what its checksum/);

  await writeFile(join(copy, 'rcm.ndb'), text);
  await writeFile(join(copy, 'another.hdb'), 'invented');
  assert.deepEqual(signatureProblems(copy), ['another.hdb has no checksum']);
  await rm(join(copy, 'another.hdb'));
  await rm(join(copy, 'rcm.ndb'));
  assert.deepEqual(signatureProblems(copy), ['rcm.ndb is not there, and its checksum is']);
  await rm(join(copy, 'rcm.ndb.sha256'));
  assert.deepEqual(signatureProblems(copy), ['no signature file is there']);
});

test('scanner: with the container stopped the client answers unavailable within its time, and the signature age is read from the directory [ST-P4-002]', async (t) => {
  const container = await started(t);
  const client = scanner(container);
  // Our own signature is there, and none of the feed.
  assert.deepEqual(await client.signatureAge(new Date()), { ok: false, reason: 'no_database' });

  // The scanner goes in the middle of a stream.
  let stopped = Promise.resolve();
  async function* cutShort() {
    yield invented;
    stopped = container.stop();
    await stopped;
    yield invented;
  }
  assert.deepEqual(await client.scan(cutShort(), 2 * invented.length), {
    outcome: 'refused',
    reason: 'cut_off',
  });
  // The stream ends with the first sign of it. The scanner is gone a moment later.
  await stopped;

  const before = performance.now();
  const answer = await client.scan(invented, invented.length);
  assert.equal(answer.outcome, 'unavailable');
  assert.ok(performance.now() - before < 2000);
  assert.equal((await client.ping()).ok, false);

  await writeFile(join(container.databaseDirectory, 'daily.cld'), 'invented');
  const age = await client.signatureAge(new Date());
  assert.ok(age.ok && age.ageSeconds >= 0 && age.ageSeconds < 60, JSON.stringify(age));
});

test('scanner: the canary file is found; a scanner that answers clean to the canary is reported as captured [ADR-042]', async (t) => {
  const container = await started(t);
  const client = scanner(container);
  assert.deepEqual(await client.canary(), { ok: true });
  await container.restartClean();
  containers.push(container.container());
  assert.deepEqual(await client.canary(), { ok: false, reason: 'captured' });
});

test('scanner: no file of the repository holds the marker whole [SR-P4-012]', async () => {
  const root = join(import.meta.dirname, '../../..');
  const files = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8' },
  )
    .split('\0')
    .filter((path) => path !== '');
  assert.ok(files.includes('packages/scanner/src/test-signature.ts'));
  const holding: string[] = [];
  for (const path of files) {
    // A file that is listed and deleted holds nothing.
    const content = await readFile(join(root, path)).catch(() => Buffer.alloc(0));
    if (content.includes(Buffer.from(marker))) holding.push(path);
  }
  assert.deepEqual(holding, []);
});

test(
  "scanner: the scanner's full signatures are loaded within its memory [SR-P4-012]",
  {
    skip: "not applicable at start: the scanner's full signatures need memory the start set does not have",
  },
  () => undefined,
);
