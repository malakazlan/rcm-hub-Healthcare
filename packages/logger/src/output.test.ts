import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const output = pathToFileURL(join(import.meta.dirname, 'output.ts')).href;
/**
 * Writes twice on the stream it is told, and tells by its status what it heard: 10, and one
 * more for each time that it was told of a loss. Then it writes a line of the log.
 */
const program = `
  import { processOutput } from ${JSON.stringify(output)};
  let losses = 0;
  const { write, flushed } = processOutput(() => (losses += 1));
  write('ready\\n');
  process.stdin.once('data', async (stream) => {
    process[String(stream)].write('one');
    process[String(stream)].write('two');
    await new Promise((resolve) => setTimeout(resolve, 100));
    write('after');
    await flushed();
    process.exit(10 + losses);
  });`;

test('logger: an output that cannot be written is told once, and nothing more is written [NFR-AVL]', async (t) => {
  for (const [stream, status, said] of [
    ['stdout', 11, 'ready\n'],
    // The stream that is left would take the line. It is not a log any more.
    ['stderr', 11, 'ready\n'],
    [null, 10, 'ready\nonetwoafter'],
  ] as const) {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', program]);
    t.after(() => child.kill('SIGKILL'));
    let text = '';
    child.stdout.on('data', (chunk: Buffer) => (text += chunk.toString()));
    await once(child.stdout, 'data');
    if (stream !== null) child[stream].destroy();
    child.stdin.write(stream ?? 'stdout');
    const [ended] = (await once(child, 'close')) as [number | null];
    assert.deepEqual([ended, text], [status, said]);
  }
});
