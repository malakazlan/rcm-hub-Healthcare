import type { Stack } from './stack.ts';

type Value = string | number | boolean | readonly Value[] | { readonly [name: string]: Value };

/** What a reader of YAML may take for a yes, a no, a nothing or a number. */
const readsAsElse = /^(?:y|n|yes|no|on|off|true|false|null)$/i;

/** A text on one line: bare when nothing in it can be read as something else, or in quotes. */
function text(value: string): string {
  if (/[\p{Cc}\u2028\u2029]/u.test(value)) {
    throw new Error('a text with a control sign cannot be written on one line');
  }
  const isBare = /^[A-Za-z/][\w./-]*$/.test(value) && !readsAsElse.test(value);
  return isBare ? value : `'${value.replaceAll("'", "''")}'`;
}

/** The lines of a value, without what stands before the first. */
function linesOf(value: Value): string[] {
  if (typeof value === 'string') return [text(value)];
  if (typeof value !== 'object') return [String(value)];
  if (Array.isArray(value)) {
    return (value as readonly Value[]).flatMap((one) =>
      linesOf(one).map((line, index) => `${index === 0 ? '- ' : '  '}${line}`),
    );
  }
  return Object.entries(value).flatMap(([name, inner]) => {
    const key = `${text(name)}:`;
    if (typeof inner !== 'object') return `${key} ${linesOf(inner).join('')}`;
    if (Object.keys(inner).length === 0) return `${key} ${Array.isArray(inner) ? '[]' : '{}'}`;
    return [key, ...linesOf(inner).map((line) => `  ${line}`)];
  });
}

/** Enough of YAML for names, texts, whole numbers, and lists and names of these. */
export const toYaml = (value: Record<string, Value>): string => `${linesOf(value).join('\n')}\n`;

const parts = ['services', 'volumes', 'networks'] as const;

/** The Compose file: the data, and nothing that is not in it. */
export const renderStack = (stack: Stack): string =>
  [
    `# Generated from tools/deploy/stack.ts. Do not edit: change that file, and run
# \`pnpm deploy:stack\`. Its four values have no default: \`pnpm deploy:stack check\` holds
# their form. The commands under the profile "release" run once each, by their names.
`,
    ...parts.map((part) => toYaml({ [part]: stack[part] as unknown as Value })),
  ].join('\n');
