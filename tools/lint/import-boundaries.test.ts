import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import { importBoundaries } from './import-boundaries.ts';
import type { WorkspacePackage } from './packages.ts';

const root = resolve('/repo');

const packages: WorkspacePackage[] = [
  { folder: 'packages/contract-staff', kind: 'contract' },
  { folder: 'packages/contract-portal', kind: 'contract' },
  { folder: 'apps/web', kind: 'web' },
  { folder: 'apps/portal', kind: 'web' },
  { folder: 'apps/unlisted', kind: 'web' },
  { folder: 'packages/buttons', kind: 'ui' },
  { folder: 'packages/tables', kind: 'ui' },
  { folder: 'packages/dispatcher', kind: 'core' },
  { folder: 'packages/logger', kind: 'core' },
  { folder: 'packages/data', kind: 'data' },
  { folder: 'packages/claims', kind: 'context' },
  { folder: 'packages/denials', kind: 'context' },
  { folder: 'apps/server', kind: 'server' },
  { folder: 'workers/packets', kind: 'worker' },
  { folder: 'packages/passkey', kind: 'core' },
  { folder: 'packages/test-db', kind: 'support' },
  { folder: 'packages/test-people', kind: 'support' },
  { folder: 'packages/kindless', kind: null },
];

const contract =
  'A contract package holds only schemas. Move the code to the package that uses it.';
const web =
  'A web app reaches the server only through its contract and the API client. Import the type from the contract package.';
const ui = 'Interface components hold no server code and no data access.';
const core = 'Core packages do not depend on a context. Pass what you need in as a port.';
const data = 'Data access does not know the contexts. The context calls it, not the reverse.';
const context = 'Import another context through its package name, never a file inside it.';
const server = 'A server program does not import interface code.';
const tool = 'Tools are not part of the product. Product code may not import them.';
const worker = 'A sandboxed child knows only the contract it answers.';
const support = 'Test support builds on the lower layers only, never on a context or a program.';
const forTests = 'Test support is for tests. Product code may not depend on it.';
const byPath = 'Import another package by its name, not by a path.';
const passkeys = 'Only packages/passkey imports the WebAuthn library. Use @rcm/passkey.';
const deep = 'Import a package through its name, never a file inside it.';
const kindless =
  'This package states no kind. Add "rcm": { "kind": "..." } to its package.json; the kinds are in tools/lint/layers.ts.';
const kindlessTarget =
  'The imported package is unknown or states no kind. Correct the name, or add "rcm": { "kind": "..." } to its package.json.';

/** The importing file, what it may import, what it may not, and the message for that. */
const rows: [file: string, allowed: string[], refused: string[], message: string][] = [
  ['packages/contract-staff/src/a.ts', ['zod'], ['@rcm/contract-portal', '@rcm/logger'], contract],
  [
    'apps/web/src/a.ts',
    ['@rcm/contract-staff', '@rcm/buttons'],
    ['@rcm/contract-portal', '@rcm/claims', '@rcm/logger', '@rcm/data', '@rcm/server'],
    web,
  ],
  ['apps/portal/src/a.ts', ['@rcm/contract-portal'], ['@rcm/contract-staff'], web],
  ['apps/unlisted/src/a.ts', ['@rcm/buttons'], ['@rcm/contract-staff'], web],
  ['packages/buttons/src/a.ts', ['@rcm/tables'], ['@rcm/data', '@rcm/contract-staff'], ui],
  [
    'packages/dispatcher/src/a.ts',
    ['@rcm/logger', '@rcm/contract-staff'],
    ['@rcm/claims', '@rcm/data'],
    core,
  ],
  ['packages/data/src/a.ts', ['@rcm/logger'], ['@rcm/claims', '@rcm/contract-staff'], data],
  [
    'packages/claims/src/a.ts',
    ['@rcm/denials', '@rcm/logger', '@rcm/contract-staff', '@rcm/data'],
    ['@rcm/denials/src/rules.ts', '@rcm/buttons', '@rcm/server'],
    context,
  ],
  [
    'apps/server/src/a.ts',
    ['@rcm/claims', '@rcm/logger', '@rcm/contract-staff', '@rcm/data', '@rcm/packets'],
    ['@rcm/buttons', '@rcm/web'],
    server,
  ],
  ['tools/sample/a.ts', ['../check/git.ts', './b.ts'], ['@rcm/logger'], tool],
  ['workers/packets/src/a.ts', ['@rcm/contract-staff'], ['@rcm/logger', '@rcm/claims'], worker],
  [
    'packages/test-db/src/a.ts',
    ['@rcm/logger', '@rcm/data', '@rcm/contract-staff', '@rcm/test-people'],
    ['@rcm/claims', '@rcm/server', '@rcm/buttons'],
    support,
  ],
  // Test support is reached from a test file of any package, and from nothing else.
  ['packages/data/src/a.test.ts', ['@rcm/test-db'], ['@rcm/claims'], data],
  ['packages/claims/src/a.test.ts', ['@rcm/test-db'], ['@rcm/test-db/src/index.ts'], deep],
  ['apps/web/src/a.test.tsx', ['@rcm/test-db'], ['@rcm/logger'], web],
  ['packages/data/src/a.ts', [], ['@rcm/test-db'], forTests],
  ['packages/data/src/test.ts', [], ['@rcm/test-db'], forTests],
  ['apps/server/src/a.ts', [], ['@rcm/test-db'], forTests],
  ['tools/sample/a.test.ts', [], ['@rcm/test-db'], forTests],
  // The WebAuthn library has one importer; tests, support and tools are no exception.
  ...['src/a.test.ts', 'src/a.tsx', 'src/test-support/a.ts'].flatMap((file) =>
    ['packages/logger', 'packages/test-db', 'packages/kindless', 'apps/server', 'tools'].map(
      (folder): [string, string[], string[], string] => [
        `${folder}/${file}`,
        ['simplewebauthn', '@simplewebauthn-other/server'],
        ['@simplewebauthn/server', '@simplewebauthn/server/helpers', '@simplewebauthn/browser'],
        passkeys,
      ],
    ),
  ),
  [
    'packages/passkey/src/a.ts',
    ['@simplewebauthn/server', '@simplewebauthn/server/helpers', '@rcm/logger'],
    ['@rcm/claims'],
    core,
  ],
  ['packages/passkey-two/src/a.ts', [], ['@simplewebauthn/server'], passkeys],
  // A path may not leave the package, whatever the kinds are.
  [
    'packages/dispatcher/src/deep/a.ts',
    ['../b.ts', '../../package.json'],
    [
      '../../../logger/src/index.ts',
      '../../../../tools/check/git.ts',
      '../../../dispatcher-two/a.ts',
    ],
    byPath,
  ],
  ['tools/sample/b.ts', ['../lint/layers.ts'], ['../../packages/logger/src/index.ts'], byPath],
  [
    'packages/dispatcher/src/b.ts',
    ['@rcm/logger'],
    ['@rcm/logger/src/index.ts', '@rcm/logger/package.json'],
    deep,
  ],
  ['packages/kindless/src/a.ts', ['node:fs'], ['@rcm/logger'], kindless],
  ['packages/no-manifest/src/a.ts', ['node:fs'], ['@rcm/logger'], kindless],
  ['packages/dispatcher/src/c.ts', ['rcm'], ['@rcm/kindless', '@rcm/nowhere'], kindlessTarget],
];

// Every way to name another module, so that none is a way round.
const forms = [
  (from: string): string => `import { a } from '${from}';`,
  (from: string): string => `import type { A } from '${from}';`,
  (from: string): string => `import '${from}';`,
  (from: string): string => `export { a } from '${from}';`,
  (from: string): string => `export * from '${from}';`,
  (from: string): string => `const a = await import('${from}');`,
  (from: string): string => `type A = import('${from}').A;`,
];

/** Ways to load the library that name no module for the reader of the code. */
const hidden = [
  'await import(`@simplewebauthn/server`);',
  "await import('@simple' + 'webauthn/server');",
  "await import('@' + `simplewebauthn/${'server'}` + '/helpers');",
  'await import(`@simplewebauthn/${name}`);',
  "await import('@simplewebauthn/' + name);",
  "require('@simplewebauthn/server');",
  "createRequire(import.meta.url)('@simplewebauthn/server');",
  "createRequire(import.meta.url)('@simplewebauthn' + '/server');",
  "import.meta.resolve('@simplewebauthn/server');",
];

test('boundaries: the WebAuthn library is named by no other package in any way [ADR-043]', () => {
  const tester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
  const at = (folder: string) => (code: string) => ({
    filename: join(root, folder, 'src/a.test.ts'),
    code,
  });
  tester.run('import-boundaries', importBoundaries(root, packages), {
    valid: [
      ...hidden.map(at('packages/passkey')),
      ...[
        "await import('zod' + name);",
        'await import(name);',
        "require('simplewebauthn');",
        "say('imports @simplewebauthn/server');",
        "name.startsWith('@simplewebauthn/');",
        'say(1 + 2, -name);',
        'say();',
      ].map(at('packages/logger')),
    ],
    invalid: ['packages/logger', 'packages/test-db', 'apps/server', 'tools'].flatMap((folder) =>
      hidden.map(at(folder)).map((each) => ({ ...each, errors: [{ message: passkeys }] })),
    ),
  });
});

test('boundaries: each forbidden import fails with its message; its allowed twin passes [ADR-001, ADR-043]', () => {
  const tester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
  tester.run('import-boundaries', importBoundaries(root, packages), {
    valid: rows.flatMap(([file, allowed]) =>
      allowed.flatMap((from) =>
        forms.map((form) => ({ filename: join(root, file), code: form(from) })),
      ),
    ),
    invalid: rows.flatMap(([file, , refused, message]) =>
      refused.flatMap((from) =>
        forms.map((form) => ({
          filename: join(root, file),
          code: form(from),
          errors: [{ message }],
        })),
      ),
    ),
  });
});
