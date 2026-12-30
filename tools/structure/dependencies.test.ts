import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gitFiles, readText } from './repo-files.ts';

/** Every package this repository may install, by the reason it is here. */
const allowed: Record<string, string> = {
  '@eslint/js': 'lint',
  '@simplewebauthn/server': 'passkeys, in packages/passkey only',
  '@types/node': 'types of Node',
  '@types/pg': 'types of the PostgreSQL driver',
  '@types/react': 'types of React',
  '@types/react-dom': 'types of React',
  '@vitejs/plugin-react': 'React in the development server',
  eslint: 'lint',
  fastify: 'the interface server',
  pg: 'the PostgreSQL driver',
  prettier: 'format',
  react: 'the web application',
  'react-dom': 'the web application',
  typescript: 'type check',
  'typescript-eslint': 'lint',
  vite: 'development server and build of the web application',
  zod: 'the schemas of inputs and outputs',
};

type Manifest = Record<string, Record<string, string> | undefined>;

function problems(path: string, manifest: Manifest): string[] {
  const isRoot = path === 'package.json';
  const refusedFields = [
    'optionalDependencies',
    'peerDependencies',
    ...(isRoot ? ['dependencies'] : []),
  ];
  const named = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies });
  return [
    ...refusedFields
      .filter((field) => manifest[field] !== undefined)
      .map((field) => `${path}: move ${field} to ${isRoot ? 'devDependencies' : 'dependencies'}`),
    ...named.flatMap(([name, version]) => {
      if (name.startsWith('@rcm/')) {
        return version === 'workspace:*' ? [] : [`${path}: name ${name} as workspace:*`];
      }
      return Object.hasOwn(allowed, name)
        ? []
        : [
            `${path}: remove ${name}, or have it approved and add it to tools/structure/dependencies.test.ts`,
          ];
    }),
  ];
}

test('structure: every dependency is on the list of section 11 [NFR-MNT-06]', () => {
  const manifests = gitFiles('--cached', '--others', '--exclude-standard').filter((path) =>
    /(^|\/)package\.json$/.test(path),
  );
  assert.ok(manifests.includes('package.json'));
  assert.deepEqual(
    manifests.flatMap((path) => problems(path, JSON.parse(readText(path)) as Manifest)),
    [],
  );

  const inPackage = (manifest: Manifest): number =>
    problems('packages/a/package.json', manifest).length;
  assert.equal(inPackage({ dependencies: { '@rcm/logger': 'workspace:*', react: '19.0.0' } }), 0);
  for (const wrong of [
    { dependencies: { 'left-pad': '1.0.0' } },
    { devDependencies: { toString: '1.0.0' } },
    { dependencies: { '@rcm/logger': '1.0.0' } },
    { devDependencies: { '@rcm/logger': 'workspace:^' } },
    { peerDependencies: { react: '19.0.0' } },
    { optionalDependencies: { react: '19.0.0' } },
  ]) {
    assert.equal(inPackage(wrong), 1, JSON.stringify(wrong));
  }
  assert.equal(problems('package.json', { dependencies: { react: '19.0.0' } }).length, 1);
});

test('structure: workspace sets the 7-day rule, no-downgrade, and no unlisted build script [NFR-SEC-05]', () => {
  const settings = readText('pnpm-workspace.yaml');
  const value = (name: string): string | undefined =>
    new RegExp(`^${name}: (.+)$`, 'm').exec(settings)?.[1];

  const sevenDays = 7 * 24 * 60;
  assert.ok(Number(value('minimumReleaseAge')) >= sevenDays, 'set minimumReleaseAge to 10080');
  assert.equal(value('trustPolicy'), 'no-downgrade');
  assert.equal(value('strictDepBuilds'), 'true');
  assert.equal(value('onlyBuiltDependencies'), '[]');
  assert.doesNotMatch(
    settings,
    /minimumReleaseAgeExclude|trustPolicyExclude|trustPolicyIgnoreAfter|dangerouslyAllowAllBuilds/,
    'remove the exception: use a version that meets the rule',
  );
});
