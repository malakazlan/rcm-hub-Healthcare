import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import type { Picture } from './plan.ts';

const windowsPlaces = [
  'Microsoft/Edge/Application/msedge.exe',
  'Google/Chrome/Application/chrome.exe',
];
const otherPlaces: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  linux: [
    '/opt/microsoft/msedge/msedge',
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ],
};

/** The browser that BROWSER_BIN names, else the first one installed in the usual places. */
export function findBrowser(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | null {
  if (env.BROWSER_BIN) return exists(env.BROWSER_BIN) ? env.BROWSER_BIN : null;
  const windowsFolders = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA];
  const places =
    platform === 'win32'
      ? windowsPlaces.flatMap((place) =>
          windowsFolders.flatMap((folder) => (folder ? [`${folder}/${place}`] : [])),
        )
      : (otherPlaces[platform] ?? []);
  return places.find(exists) ?? null;
}

/** Takes one picture. The profile is a folder of its own, so that an open browser is not used. */
export async function takePicture(
  browser: string,
  { address, width, height }: Picture,
  file: string,
  profile: string,
): Promise<void> {
  const child = spawn(
    browser,
    [
      '--headless',
      '--hide-scrollbars',
      '--no-first-run',
      `--user-data-dir=${profile}`,
      `--window-size=${String(width)},${String(height)}`,
      // Lets the page finish its requests: five seconds of its own clock, which runs fast.
      '--virtual-time-budget=5000',
      `--screenshot=${file}`,
      address,
    ],
    { stdio: 'ignore', timeout: 60_000 },
  );
  await once(child, 'exit');
}
