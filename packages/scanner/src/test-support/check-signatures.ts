import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ending = '.sha256';

/**
 * What is wrong with a folder of signature files: each needs its checksum beside it, as
 * `sha256sum` writes it. The origin of ours is this repository.
 */
export function signatureProblems(directory: string): string[] {
  const names = readdirSync(directory).sort();
  const files = names.filter((name) => !name.endsWith(ending));
  const sums = names.filter((name) => name.endsWith(ending));
  if (names.length === 0) return ['no signature file is there'];
  return [
    ...files.flatMap((name) => {
      if (!sums.includes(name + ending)) return [`${name} has no checksum`];
      const sum = createHash('sha256')
        .update(readFileSync(join(directory, name)))
        .digest('hex');
      return readFileSync(join(directory, name + ending), 'utf8') === `${sum}  ${name}\n`
        ? []
        : [`${name} is not what its checksum says`];
    }),
    ...sums
      .map((name) => name.slice(0, -ending.length))
      .filter((name) => !files.includes(name))
      .map((name) => `${name} is not there, and its checksum is`),
  ];
}
