import { resolve } from 'node:path';
import { deployables, writeContext } from './context.ts';

/**
 * `pnpm deploy:context <image> [folder]` writes the folder an image is built from. Nothing
 * is fetched while building: everything that is not in the repository is fetched here,
 * against its checksum.
 */
const [name = '', folder = `dist/deploy/${name}`, ...rest] = process.argv.slice(2);
if (!deployables.includes(name) || rest.length > 0) {
  console.error(`deploy:context: name one image (${deployables.join(', ')}), then its folder`);
  process.exitCode = 2;
} else {
  try {
    await writeContext(name, resolve(folder));
    console.log(`the build context of ${name} is in ${resolve(folder)}`);
  } catch (error) {
    console.error(`deploy:context: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
