import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { licenceProblems, type LicenceList } from './licences.ts';
import { gitFiles, readText, root } from './repo-files.ts';

interface Worker {
  name: string;
  /** As `pyproject.toml` names them. */
  dependencies: string;
}

const workers: Worker[] = [
  { name: 'page-draw', dependencies: '["pillow==13.0.0", "pypdfium2==5.16.0"]' },
  { name: 'page-read', dependencies: '["tesserocr==2.13.0"]' },
];
const textOf = (worker: string, name: string): string => readText(`workers/${worker}/${name}`);
const packagesOf = (worker: string): Locked[] => locked(textOf(worker, 'uv.lock')).slice(1);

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
  const interpreters = workers.map(({ name, dependencies }) => {
    const folder = `workers/${name}`;
    const check = spawnSync('uv', ['lock', '--check', '--directory', join(root, folder)], {
      encoding: 'utf8',
    });
    assert.equal(
      check.error,
      undefined,
      'install uv, which pins and fetches Python: https://docs.astral.sh/uv/',
    );
    assert.equal(check.status, 0, `run \`uv lock\` in ${folder}: ${check.stderr}`);

    const [own, ...others] = locked(textOf(name, 'uv.lock'));
    assert.equal(own?.name, name);
    assert.ok(own.entry.includes('\nsource = { virtual = "." }\n'));
    // Nothing comes with a package that the settings do not name.
    const named = others.map((other) => `"${other.name}==${other.version}"`);
    assert.equal(`[${named.join(', ')}]`, dependencies);
    assert.deepEqual(others.flatMap(loose), []);

    const settings = textOf(name, 'pyproject.toml').split('\n');
    for (const line of [
      'requires-python = "==3.14.*"',
      `dependencies = ${dependencies}`,
      'exclude-newer = "2026-12-22T00:00:00Z"',
      // The lock names the source of a package too: nothing is ever built of it.
      'no-build = true',
    ]) {
      assert.ok(settings.includes(line), `${name}: ${line}`);
    }

    const interpreter = textOf(name, '.python-version').trim();
    const { python, ...pins } = JSON.parse(textOf(name, 'pins.json')) as Record<
      string,
      { version: string }
    >;
    assert.deepEqual(python, { version: interpreter });
    for (const { name: other, version } of others) {
      assert.deepEqual(pins[other], { version }, other);
    }
    assert.match(interpreter, /^3\.14\.\d+$/);
    return interpreter;
  });

  const [pillow] = packagesOf('page-draw');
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

  // Python has these places in the repository and one version, and the pipeline takes it.
  assert.deepEqual(
    gitFiles('--cached', '--others', '--exclude-standard', '*uv.lock').sort(),
    workers.map(({ name }) => `workers/${name}/uv.lock`),
  );
  const [interpreter = '', ...same] = interpreters;
  assert.ok(same.every((other) => other === interpreter));
  assert.equal(
    readText('.github/workflows/ci.yml').split(`python-version: ${interpreter}\n`).length,
    3,
  );
});

test('python toolchain: each package has the licence that was read [ADR-001]', () => {
  // By hand: read in the packages themselves on 2026-12-29.
  const read = [
    ['page-draw', 'pillow', '13.0.0', 'License-Expression: MIT-CMU'],
    ['page-draw', 'pypdfium2', '5.16.0', 'License: BSD-3-Clause, Apache-2.0, dependency licenses'],
    ['page-read', 'tesserocr', '2.13.0', 'License: MIT'],
  ];
  const installed = '.venv/lib/python3.14/site-packages';
  for (const [worker = '', name = '', version = '', licence = ''] of read) {
    const about = textOf(worker, `${installed}/${name}-${version}.dist-info/METADATA`).split('\n');
    assert.ok(about.includes(licence), `${name} ${version} has another licence: read it`);
  }
  assert.deepEqual(
    read.map(([worker, name, version]) => [worker, name, version]),
    workers.flatMap(({ name: worker }) =>
      packagesOf(worker).map(({ name, version }) => [worker, name, version]),
    ),
  );
  // PDFium, BSD-3-Clause and Apache-2.0, comes inside pypdfium2.
  const { build } = JSON.parse(textOf('page-draw', `${installed}/pypdfium2_raw/version.json`)) as {
    build: number;
  };
  assert.equal(build, 8216);

  // The list names every library that comes inside tesserocr, with the licence of each.
  const list = JSON.parse(readText('tools/structure/licences.json')) as PythonLicences;
  const { python } = list;
  const inside = readdirSync(join(root, 'workers/page-read', installed, 'tesserocr.libs')).map(
    (file) => file.replace(/-[0-9a-f]{8}\.so.*$/, ''),
  );
  assert.deepEqual(
    python.map(({ bundled, ...rest }) => ({ ...rest, bundled: Object.keys(bundled) })),
    [{ package: 'tesserocr', version: '2.13.0', licence: 'MIT', bundled: inside.sort() }],
  );
});

interface PythonLicences extends LicenceList {
  exceptions: (LicenceList['exceptions'][number] & { library?: string; licence?: string })[];
  python: { package: string; version: string; licence: string; bundled: Record<string, string> }[];
}

/** An exception holds for one library of one package, with the licence it names and no other. */
const problemsInside = (list: PythonLicences, today: Date): string[] =>
  list.python.flatMap(({ package: name, version, bundled }) =>
    Object.entries(bundled).flatMap(([library, licence]) =>
      licenceProblems(
        [{ name: `${name}/${library}`, version, licence }],
        {
          allowed: list.allowed,
          exceptions: list.exceptions
            .filter(
              (one) => one.package === name && one.library === library && one.licence === licence,
            )
            .map((one) => ({ ...one, package: `${name}/${library}` })),
        },
        today,
      ),
    ),
  );

test('python toolchain: each library inside a package has an allowed licence or an exception of its own [NFR-MNT-06]', () => {
  const list = JSON.parse(readText('tools/structure/licences.json')) as PythonLicences;
  assert.deepEqual(problemsInside(list, new Date()), []);

  const [tesserocr] = list.python;
  assert.ok(tesserocr);
  const changed = (library: string, licence: string): string[] =>
    problemsInside(
      {
        ...list,
        python: [{ ...tesserocr, bundled: { ...tesserocr.bundled, [library]: licence } }],
      },
      new Date(),
    );
  assert.match(
    changed('libtiff', 'AGPL-3.0-only').join('\n'),
    /^tesserocr\/libtiff@.*AGPL-3\.0-only/,
  );
  // The exception is for libjbig alone, and for its licence of today.
  assert.equal(changed('libtiff', 'GPL-2.0-or-later').length, 1);
  assert.equal(changed('libjbig', 'AGPL-3.0-only').length, 1);
  assert.equal(problemsInside({ ...list, exceptions: [] }, new Date()).length, 1);
});

test('python toolchain: the engine and its two models are the pinned ones, from the repository and by their hashes [ADR-009]', () => {
  const { tesserocr, tesseract, models } = JSON.parse(textOf('page-read', 'pins.json')) as {
    tesserocr: object;
    tesseract: { version: string };
    models: Record<string, { file: string; sha256: string; licence: string }>;
  };
  assert.deepEqual(tesserocr, { version: '2.13.0' });
  // The engine inside the package tells its version in the name of its library.
  const libraries = 'workers/page-read/.venv/lib/python3.14/site-packages/tesserocr.libs';
  assert.equal(
    readdirSync(join(root, libraries)).filter((file) =>
      new RegExp(`^libtesseract-[0-9a-f]{8}\\.so\\.${tesseract.version}$`).test(file),
    ).length,
    1,
  );
  // By hand: from tessdata_fast at 87416418657359cb625c412a48b6e1d6d41c29bd.
  const from = { source: 'tessdata_fast', commit: '87416418657359cb625c412a48b6e1d6d41c29bd' };
  const licence = 'Apache-2.0';
  assert.deepEqual(models, {
    eng: {
      file: 'models/eng.traineddata',
      sha256: '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2',
      ...from,
      licence,
    },
    osd: {
      file: 'models/osd.traineddata',
      sha256: '9cf5d576fcc47564f11265841e5ca839001e7e6f38ff7f7aacf46d15a96b00ff',
      ...from,
      licence,
    },
  });
  for (const { file, sha256 } of Object.values(models)) {
    const bytes = readFileSync(join(root, 'workers/page-read', file));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, file);
  }
  const files = Object.values(models).map(({ file }) => `workers/page-read/${file}`);
  // No other model is in the repository, and the list of licences names each.
  assert.deepEqual(
    gitFiles('--cached', '--others', '--exclude-standard', 'workers/page-read/models').sort(),
    files,
  );
  const list = JSON.parse(readText('tools/structure/licences.json')) as {
    allowed: string[];
    models: { file: string; licence: string }[];
  };
  assert.deepEqual(
    list.models,
    files.map((file) => ({ file, licence })),
  );
  assert.ok(list.allowed.includes(licence));
});
