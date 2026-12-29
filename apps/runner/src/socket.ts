/**
 * The socket on which a runner listens. Its folder is the proof of who the runner is, so it
 * belongs to the runner alone: whoever could write there could listen in its place.
 */
import { chmodSync, lstatSync, rmSync, type Stats } from 'node:fs';
import type { Server } from 'node:net';
import { dirname } from 'node:path';
import { wrong } from '@rcm/work-channel';

const name = 'RCM_RUNNER_SOCKET';
const others = 0o007;

const look = (path: string): Stats | undefined => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

/** Refuses a folder that is not our own or that is open to others. */
export function refuseFolder(path: string, user = process.getuid?.()): void {
  const folder = look(dirname(path));
  if (folder?.isDirectory() !== true) throw wrong(name, `the folder of ${name} is not there`);
  if (folder.uid !== user) throw wrong(name, `the folder of ${name} is not of this user`);
  if ((folder.mode & others) !== 0) throw wrong(name, `the folder of ${name} is open to others`);
}

/** Listens there, in place of an earlier run that left its socket behind. */
export async function listenAt(server: Server, path: string): Promise<void> {
  refuseFolder(path);
  const left = look(path);
  if (left !== undefined && !left.isSocket()) {
    throw wrong(name, `there is a file at ${name} that is no socket`);
  }
  rmSync(path, { force: true });
  await new Promise<void>((resolve, reject) => {
    // Its own error holds the path.
    server.once('error', () => {
      reject(wrong(name, `nothing can listen at ${name}`));
    });
    server.listen(path, resolve);
  });
  chmodSync(path, 0o660);
}
