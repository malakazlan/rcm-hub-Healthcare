import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { gitFiles, readText, root } from './repo-files.ts';

type Manifest = Record<string, Record<string, string> | undefined>;

const libraryName = /@simplewebauthn\b/;

test('structure: the WebAuthn library is pinned exactly and named by one package [NFR-MNT-06, ADR-043]', () => {
  const named = gitFiles('--cached', '--others', '--exclude-standard')
    .filter((path) => /(^|\/)package\.json$/.test(path))
    .flatMap((path) => {
      const { dependencies, devDependencies } = JSON.parse(readText(path)) as Manifest;
      return Object.entries({ ...dependencies, ...devDependencies })
        .filter(([name]) => libraryName.test(name))
        .map(([name, version]) => `${path}: ${name}@${version}`);
    });
  // A new version may change a default: read its changes, then run the tests of the package.
  assert.deepEqual(named, ['packages/passkey/package.json: @simplewebauthn/server@14.2.1']);
});

test('structure: the types of @rcm/passkey name nothing of the WebAuthn library [ADR-043]', () => {
  const { config } = ts.readConfigFile(join(root, 'tsconfig.json'), (path) =>
    ts.sys.readFile(path),
  ) as { config: object };
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root);
  const program = ts.createProgram([join(root, 'packages/passkey/src/index.ts')], {
    ...options,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
  });
  const declared = new Map<string, string>();
  program.emit(undefined, (path, text) => declared.set(path.replaceAll('\\', '/'), text));

  const own = [...declared].filter(([path]) => path.includes('/packages/passkey/src/'));
  const entry = own.find(([path]) => path.endsWith('/index.d.ts'))?.[1] ?? '';
  assert.match(entry, /verifiedEnrolment/);
  assert.deepEqual(
    own.filter(([, text]) => libraryName.test(text)).map(([path]) => path),
    [],
    'say it in our own types',
  );
});
