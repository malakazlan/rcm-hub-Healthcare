import { secretShapes, type SecretShape } from './secret-shapes.ts';

export interface Finding {
  file: string;
  line: number;
  shape: string;
}

export const secretsFix =
  'remove the value and read it from the environment; if it was ever pushed, replace it at its issuer. ' +
  'If it is no secret, narrow the shape in tools/check/secret-shapes.ts';

export function findSecrets(file: string, text: string): Finding[] {
  const isBinary = text.includes('\0');
  if (isBinary) return [];
  return text
    .split('\n')
    .flatMap((content, index) =>
      secretShapes
        .filter((shape) => matches(shape, content))
        .map((shape) => ({ file, line: index + 1, shape: shape.name })),
    );
}

/** Names the place and the shape, never the text that was found. */
export const describeFinding = ({ file, line, shape }: Finding): string =>
  `${file}:${String(line)} looks like a secret (${shape})`;

function matches({ pattern, accepts }: SecretShape, content: string): boolean {
  if (!accepts) return pattern.test(content);
  return [...content.matchAll(new RegExp(pattern, 'gi'))].some((match) =>
    accepts(match[1] ?? match[2] ?? '', content.slice(match.index + match[0].length)),
  );
}
