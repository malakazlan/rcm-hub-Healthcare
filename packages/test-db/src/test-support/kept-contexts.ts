import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Containers } from '../deployed.ts';

/** Writes what an image is built from: one file of this many bytes. The image has no base. */
export function writeSizedContext(folder: string, bytes: number): void {
  writeFileSync(join(folder, 'kept'), Buffer.alloc(bytes, 'x'));
  writeFileSync(join(folder, 'Dockerfile'), 'FROM scratch\nCOPY kept /\n');
}

/**
 * The copies of build contexts of about this size that Docker holds in its build cache. Others
 * build at the same time, so a test takes a size that is its own.
 */
export function keptContexts(suite: Containers, bytes: number): string[] {
  const units: Record<string, number> = { B: 1, kB: 1e3, MB: 1e6, GB: 1e9 };
  const listed = suite.run(['buildx', 'du', '--filter=type=source.local', '--format=json']);
  return listed
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { ID: string; Size: string })
    .filter(({ Size }) => {
      const [, number, unit = ''] = /^([\d.]+)([kMG]?B)$/.exec(Size) ?? [];
      // One that is not read would be one that is not counted.
      if (number === undefined) throw new Error(`"${Size}" is not a size that is known here`);
      return Math.abs((Number(number) * (units[unit] ?? 0)) / bytes - 1) < 0.02;
    })
    .map(({ ID }) => ID);
}
