import { resolve } from 'node:path';
import { deployables, pinnedPackages, writeContext } from './context.ts';

/**
 * `pnpm deploy:context <image> [folder]` writes the folder an image is built from. Nothing
 * is fetched while building: everything that is not in the repository is fetched here,
 * against its checksum. The tests give `--uncommitted`: they build from a tree in work.
 */
const option = '--uncommitted';
const words = process.argv.slice(2);
const [name = '', folder = `dist/deploy/${name}`, ...rest] = words.filter(
  (word) => word !== option,
);
if (!deployables.includes(name) || folder.startsWith('-') || rest.length > 0) {
  console.error(
    `deploy:context: name one image (${deployables.join(', ')}), then its folder [${option}]`,
  );
  process.exitCode = 2;
} else {
  try {
    await writeContext(name, resolve(folder), pinnedPackages(name), {
      takesUncommitted: words.includes(option),
    });
    console.log(`the build context of ${name} is in ${resolve(folder)}`);
  } catch (error) {
    console.error(`deploy:context: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
