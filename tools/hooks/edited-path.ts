import { relative, resolve } from 'node:path';

/** The one path given on the command line, relative to the root and with forward slashes. */
export function editedPath(root: string): string {
  const given = process.argv[2];
  if (given === undefined) throw new Error('give the path of the edited file');
  return relative(root, resolve(given)).replaceAll('\\', '/');
}
