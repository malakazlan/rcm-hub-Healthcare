import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { findBrowser, takePicture } from './browser.ts';
import { startFrame } from './frame.ts';
import { pages } from './pages.ts';
import { plan } from './plan.ts';

const root = resolve(import.meta.dirname, '../..');
const site = `http://127.0.0.1:${process.env.WEB_PORT ?? '5173'}`;

const problem = await takeAll();
if (problem !== null) {
  console.error(problem);
  process.exitCode = 1;
}

/** Null when every picture was taken, else what to do. */
async function takeAll(): Promise<string | null> {
  const browser = findBrowser(process.env);
  if (browser === null) {
    return 'no browser found: set BROWSER_BIN to the program file of Edge, Chrome or Chromium';
  }
  const isRunning = await fetch(site).then(
    (response) => response.ok,
    () => false,
  );
  if (!isRunning) return `nothing answers at ${site}: run \`pnpm dev\` in another terminal first`;

  const folder = join(root, 'screens');
  mkdirSync(folder, { recursive: true });
  const profile = mkdtempSync(join(tmpdir(), 'screens-'));
  const frame = await startFrame();
  try {
    for (const picture of plan(site, pages)) {
      const file = join(folder, picture.file);
      // An old picture must not pass for a new one.
      rmSync(file, { force: true });
      await takePicture(browser, { ...picture, address: frame.around(picture) }, file, profile);
      if (!existsSync(file)) return `${browser} took no picture of ${picture.address}`;
      console.log(file);
    }
    return null;
  } finally {
    frame.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}
