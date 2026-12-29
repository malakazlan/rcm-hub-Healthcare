import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { ESLint, RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import { localTime } from './local-time.ts';

const root = resolve('/repo');
const message =
  'The database alone converts an instant (platform.local_date, platform.firm_today). Count days with @rcm/time.';

const formats = [
  `new Intl.DateTimeFormat('en-US');`,
  `Intl.DateTimeFormat('en-US');`,
  `new Intl['DateTimeFormat']('en-US');`,
  `new globalThis.Intl.DateTimeFormat('en-US');`,
  `const { DateTimeFormat } = Intl;`,
  `const make = Intl.DateTimeFormat;`,
];
const refused = [
  ...[
    'getDate',
    'getDay',
    'getMonth',
    'getFullYear',
    'getHours',
    'getMinutes',
    'setDate',
    'setMonth',
    'setFullYear',
    'setHours',
    'getTimezoneOffset',
    'toLocaleDateString',
    'toLocaleTimeString',
    'toLocaleString',
  ].flatMap((name) => [`moment.${name}();`, `new Date()?.${name}();`]),
  `moment['getHours']();`,
  'moment[`getHours`]();',
  `const read = moment.getHours;`,
  `const { getHours } = Date.prototype;`,
  `new Date(start).toLocaleString('en-US', { timeZone: 'UTC' });`,
  `Date.prototype.toLocaleString.call(moment);`,
];
const harmless = [
  `moment.getUTCDate();`,
  `moment.setUTCHours(0);`,
  `moment.toISOString();`,
  `Date.UTC(2027, 0, 1);`,
  `new Intl.NumberFormat('en-US').format(1);`,
  `const getDate = () => 1; getDate();`,
  `const tab = { getDate: 1 };`,
];
const refusedIn = [
  'packages/claims/src/a.ts',
  'apps/api/src/a.ts',
  'apps/web/src/a.tsx',
  'packages/time-two/src/a.ts',
  'tools/check/a.ts',
  'workers/one/src/a.ts',
];
const time = 'packages/time/src/index.ts';
/** The one file outside that may write an instant in a zone, to show it. */
const display = 'apps/web/src/show-instant.ts';
const notTheDisplay = [
  'apps/web/src/screens/show-instant.ts',
  'apps/web/src/show-instant.tsx',
  'apps/api/src/show-instant.ts',
];

const cases = (files: string[], codes: string[]): { filename: string; code: string }[] =>
  files.flatMap((file) => codes.map((code) => ({ filename: join(root, file), code })));

test('boundaries: the local time of the machine is refused outside the time module, and one file may show an instant [ADR-038]', () => {
  const tester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
  tester.run('local-time', localTime(root), {
    valid: [
      ...cases([time], [...formats, ...refused]),
      ...cases([display], formats),
      ...cases(refusedIn, harmless),
    ],
    invalid: [
      ...cases(refusedIn, [...formats, ...refused]),
      ...cases(notTheDisplay, formats),
      ...cases([display], refused),
    ].map((each) => ({ ...each, errors: [{ message }] })),
  });
});

test('boundaries: the rule of local time is switched on [ADR-038]', async () => {
  const repository = resolve(import.meta.dirname, '../..');
  const eslint = new ESLint({
    cwd: repository,
    overrideConfig: [tseslint.configs.disableTypeChecked],
  });
  const rulesBroken = async (path: string): Promise<(string | null)[]> => {
    const [report] = await eslint.lintText(`new Date().getHours();\n`, {
      filePath: join(repository, path),
    });
    return (report?.messages ?? []).map(({ ruleId }) => ruleId);
  };
  assert.deepEqual(await rulesBroken('packages/sample/src/a.ts'), ['rcm/local-time']);
  assert.deepEqual(await rulesBroken('apps/sample/src/a.tsx'), ['rcm/local-time']);
  assert.deepEqual(await rulesBroken('packages/time/src/a.ts'), []);
});
