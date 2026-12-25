export interface SecretShape {
  name: string;
  pattern: RegExp;
  /** A further test of the first group, for shapes that a pattern alone finds too often. */
  accepts?: (value: string) => boolean;
}

// Patterns are joined from parts, so that neither our scan nor another one finds this file.
const shape = (name: string, ...parts: string[]): SecretShape => ({
  name,
  pattern: new RegExp(parts.join('')),
});

const secretName = '(?:key|secret|token|password|passwd)[\\w-]*["\']?';
const typeAnnotation = '(?:\\s*:\\s*\\w+(?=\\s*=))?';
const quotedValue = '["\'`]([^\\s"\'`]{20,})["\'`]';
const bareValue = '([\\w+/=-]{20,})(?=[\\s,;]|$)';

export const secretShapes: SecretShape[] = [
  shape('private key', '-----BEGIN ', '(?:[A-Z]+ )*', 'PRIVATE KEY', '(?: BLOCK)?-----'),
  shape('AWS access key', '\\b(?:AK', 'IA|AS', 'IA)[A-Z0-9]{16}\\b'),
  shape('GitHub token', '\\b(?:gh', '[pousr]_\\w{36}|github', '_pat_\\w{50})'),
  shape('Slack token', '\\bxo', 'x[abeoprs]-[\\w-]{10}'),
  shape('Google API key', '\\bAI', 'za[\\w-]{35}'),
  shape('Stripe key', '\\b[rs]k', '_(?:live|test)_\\w{16}'),
  shape('npm token', '\\bnpm', '_[A-Za-z0-9]{36}'),
  shape('sk- API key', '\\bsk', '-[\\w-]{32}'),
  {
    name: 'secret value',
    pattern: new RegExp(
      `${secretName}${typeAnnotation}\\s*[:=]\\s*(?:${quotedValue}|${bareValue})`,
      'i',
    ),
    accepts: isRandom,
  },
];

/** Letters mixed with digits, and too many different ones for a word or a file name. */
function isRandom(value: string): boolean {
  return /\d/.test(value) && /[a-z]/i.test(value) && bitsPerCharacter(value) >= 3.5;
}

function bitsPerCharacter(value: string): number {
  const counts = new Map<string, number>();
  for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const share = count / value.length;
    bits -= share * Math.log2(share);
  }
  return bits;
}
