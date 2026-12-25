import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import { logCalls } from './log-calls.ts';

const root = resolve('/repo');
const message = 'Log with `log.info(code, fields)`. Free text can carry patient data.';

const writes = [
  `console.log('text');`,
  `console['error']('text');`,
  `console?.warn('text');`,
  `globalThis.console.log('text');`,
  `const print = console.log;`,
  `const { log } = console;`,
  `const out = console;`,
  `import { log } from 'node:console';`,
  `import print from 'console';`,
  `process.stdout.write('text');`,
  `process.stderr.write('text');`,
  `process['stdout'].write('text');`,
  `globalThis.process.stderr.write('text');`,
  `import process from 'node:process'; process.stdout.write('text');`,
  `import { stdout } from 'node:process';`,
  `const { stderr } = process;`,
];
const harmless = [
  `log.info('service.start', {});`,
  `const console = open(); console.log('text');`,
  `const tab = { console: 1 }; tab.console;`,
  `process.exitCode = 1;`,
  `import { argv } from 'node:process';`,
  `const { env } = process;`,
  `child.stdout.write('text');`,
];
const refusedIn = [
  'packages/claims/src/a.ts',
  'apps/server/src/a.ts',
  'packages/logger-two/src/a.ts',
];
const allowedIn = ['packages/logger/src/index.ts', 'tools/check/main.ts'];

const cases = (files: string[], codes: string[]): { filename: string; code: string }[] =>
  files.flatMap((file) => codes.map((code) => ({ filename: join(root, file), code })));

test('boundaries: console and stream writes outside the logger fail; inside it they pass', () => {
  const tester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
  tester.run('log-calls', logCalls(root), {
    valid: [...cases(allowedIn, writes), ...cases(refusedIn, harmless)],
    invalid: cases(refusedIn, writes).map((each) => ({ ...each, errors: [{ message }] })),
  });
});
