import { spawn } from 'node:child_process';

/**
 * Runs this Node several times at once, waits for all, and writes what each wrote, one after
 * the other. Its argument is the list of their arguments. It fails when any of them did.
 */
const runs = JSON.parse(process.argv[2] ?? '') as string[][];

const ended = await Promise.all(
  runs.map(async (args) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const written: Buffer[] = [];
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (part: Buffer) => written.push(part));
    }
    const code = await new Promise<number | null>((done, fail) => {
      child.on('error', fail);
      child.on('close', done);
    });
    return { code, written };
  }),
);
for (const { written } of ended) process.stdout.write(Buffer.concat(written));
if (ended.some(({ code }) => code !== 0)) process.exitCode = 1;
