import assert from 'node:assert/strict';
import { test } from 'node:test';
import { colourLiterals } from './colours.ts';
import { gitFiles, readText } from './repo-files.ts';

const tokens = 'packages/ui/src/tokens.css';

// Joined at run time, so that this file passes its own test.
const hash = '#';
const named = ['re', 'd'].join('');
const literals = [
  `${hash}fff`,
  `${hash}1D69D7`,
  `${hash}1d69d780`,
  ...['rgb', 'rgba', 'hsl', 'oklch', 'color'].map((name) => `${name}(0 0 0)`),
  named,
  `1px solid ${named}`,
];

test('structure: no colour is written outside the tokens file', () => {
  const files = gitFiles('--cached', '--others', '--exclude-standard').filter((path) =>
    /\.(?:css|tsx?)$/.test(path),
  );
  assert.ok(files.includes(tokens));
  assert.deepEqual(
    files
      .filter((path) => path !== tokens)
      .flatMap((path) =>
        colourLiterals(path, readText(path)).map(
          (line) => `${path}:${String(line)}: use a token of ${tokens}`,
        ),
      ),
    [],
  );
  assert.ok(colourLiterals(tokens, readText(tokens)).length > 0);

  for (const literal of literals) {
    for (const [path, text] of [
      ['a.css', `a {\n  border: ${literal};\n}\n`],
      ['a.css', `a {\n  --x: ${literal}\n}\n`],
      ['a.ts', `const a =\n  '${literal}';\n`],
      ['a.ts', `const a =\n  \`\${b} ${literal}\`;\n`],
      ['a.tsx', `const a = <p\n  color="${literal}" />;\n`],
    ] as const) {
      assert.deepEqual(colourLiterals(path, text), [2], `${path}: ${text}`);
    }
  }
  for (const [path, text] of [
    ['a.css', `/* ${named} */\n${hash}fade:hover { color: var(--${named}-500) }\n.${named} {}\n`],
    ['a.css', 'a { color: currentColor; background: transparent }\n'],
    ['a.ts', `// ${named} ${hash}fff\nconst ${named} = 'coloured';\n`],
    ['a.tsx', `const a = <p className="a-${named}">${named}</p>;\n`],
  ] as const) {
    assert.deepEqual(colourLiterals(path, text), [], `${path}: ${text}`);
  }
});
