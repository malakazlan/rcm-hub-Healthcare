import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gitFiles, readText } from './repo-files.ts';

/** Every package this repository may install, by the reason it is here. */
const allowed: Record<string, string> = {
  '@eslint/js': 'lint',
  '@types/node': 'types of Node',
  eslint: 'lint',
  prettier: 'format',
  typescript: 'type check',
  'typescript-eslint': 'lint',
};

test('structure: every dependency is on the list of section 11 [NFR-MNT-06]', () => {
  const manifests = gitFiles('--cached', '--others', '--exclude-standard').filter((path) =>
    /(^|\/)package\.json$/.test(path),
  );
  assert.ok(manifests.includes('package.json'));
  for (const path of manifests) {
    const manifest = JSON.parse(readText(path)) as Record<string, object | undefined>;
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      assert.equal(manifest[field], undefined, `${path}: move ${field} to devDependencies`);
    }
    for (const name of Object.keys(manifest['devDependencies'] ?? {})) {
      assert.ok(
        name in allowed,
        `${path}: remove ${name}, or have it approved and add it to tools/structure/dependencies.test.ts`,
      );
    }
  }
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
