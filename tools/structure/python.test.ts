import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitFiles, readText, root } from './repo-files.ts';

const folder = 'workers/page-draw';
const text = (name: string): string => readText(`${folder}/${name}`);

interface Locked {
  name: string;
  version: string;
  entry: string;
}

/** The packages of a lock file, each with its own part of the text. */
const locked = (lock: string): Locked[] =>
  lock
    .split('\n[[package]]\n')
    .slice(1)
    .map((entry) => ({
      name: /^name = "(.+)"$/m.exec(entry)?.[1] ?? '',
      version: /^version = "(.+)"$/m.exec(entry)?.[1] ?? '',
      entry,
    }));

/** What of a locked package could be anything but one finished build that is named by its hash. */
function loose({ name, entry }: Locked): string[] {
  const files = entry.split('\n').filter((line) => line.includes('url = '));
  const hashed =
    /\{ url = "https:\/\/files\.pythonhosted\.org\/[^"]+", hash = "sha256:[0-9a-f]{64}"/;
  const isBuilt = /-(?:cp314-cp314|py3-none)-manylinux[^"]*_x86_64\.whl"/;
  return [
    ...(entry.includes('\nsource = { registry = "https://pypi.org/simple" }\n')
      ? []
      : [`${name} does not come from the registry`]),
    ...files.filter((line) => !hashed.test(line)).map(() => `${name} has a file without a hash`),
    ...(files.some((line) => isBuilt.test(line)) ? [] : [`${name} has no build for the server`]),
  ];
}

test('python toolchain: the lock is current, every package has hashes, no source build, the pins agree with the lock and the interpreter file [ADR-001]', () => {
  const check = spawnSync('uv', ['lock', '--check', '--directory', join(root, folder)], {
    encoding: 'utf8',
  });
  assert.equal(
    check.error,
    undefined,
    'install uv, which pins and fetches Python: https://docs.astral.sh/uv/',
  );
  assert.equal(check.status, 0, `run \`uv lock\` in ${folder}: ${check.stderr}`);

  const packages = locked(text('uv.lock'));
  assert.deepEqual(
    packages.map(({ name }) => name),
    ['page-draw', 'pillow', 'pypdfium2'],
  );
  const [own, ...others] = packages;
  assert.ok(own?.entry.includes('\nsource = { virtual = "." }\n'));
  assert.deepEqual(others.flatMap(loose), []);
  const [pillow] = others;
  assert.ok(pillow);
  const wrong = (from: string | RegExp, to: string): string[] =>
    loose({ ...pillow, entry: pillow.entry.replaceAll(from, to) });
  assert.deepEqual(wrong(/^source.*$/gm, 'source = { git = "https://example.test/x" }'), [
    'pillow does not come from the registry',
  ]);
  assert.ok(wrong(/, hash = "[^"]+"/g, '').includes('pillow has a file without a hash'));
  assert.deepEqual(wrong(/-cp314-cp314-/g, '-cp313-cp313-'), [
    'pillow has no build for the server',
  ]);

  const settings = text('pyproject.toml').split('\n');
  for (const line of [
    'requires-python = "==3.14.*"',
    'dependencies = ["pillow==13.0.0", "pypdfium2==5.16.0"]',
    'exclude-newer = "2026-12-22T00:00:00Z"',
    // The lock names the source of a package too: nothing is ever built of it.
    'no-build = true',
  ]) {
    assert.ok(settings.includes(line), line);
  }

  const pins = JSON.parse(text('pins.json')) as Record<string, { version: string }>;
  const interpreter = text('.python-version').trim();
  assert.deepEqual(pins, {
    python: { version: interpreter },
    ...Object.fromEntries(others.map(({ name, version }) => [name, { version }])),
  });
  assert.match(interpreter, /^3\.14\.\d+$/);
  // Python has one place in the repository, and the pipeline takes the same one.
  assert.deepEqual(gitFiles('--cached', '--others', '--exclude-standard', '*uv.lock'), [
    `${folder}/uv.lock`,
  ]);
  assert.equal(
    readText('.github/workflows/ci.yml').split(`python-version: ${interpreter}\n`).length,
    3,
  );
});

test('python toolchain: each package has the licence that was read [ADR-001]', () => {
  // By hand: read in the packages themselves on 2026-12-29.
  const read = [
    ['pillow', '13.0.0', 'License-Expression: MIT-CMU'],
    ['pypdfium2', '5.16.0', 'License: BSD-3-Clause, Apache-2.0, dependency licenses'],
  ];
  const installed = '.venv/lib/python3.14/site-packages';
  for (const [name = '', version = '', licence = ''] of read) {
    const about = text(`${installed}/${name}-${version}.dist-info/METADATA`).split('\n');
    assert.ok(about.includes(licence), `${name} ${version} has another licence: read it`);
  }
  assert.deepEqual(
    read.map(([name, version]) => [name, version]),
    locked(text('uv.lock'))
      .slice(1)
      .map(({ name, version }) => [name, version]),
  );
  // PDFium, BSD-3-Clause and Apache-2.0, comes inside pypdfium2.
  const { build } = JSON.parse(text(`${installed}/pypdfium2_raw/version.json`)) as {
    build: number;
  };
  assert.equal(build, 8216);
});
