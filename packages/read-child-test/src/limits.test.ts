import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  answered,
  blank,
  clean,
  readChild,
  requestFor,
  runLimits,
  verdict,
  withReadChild,
  type Page,
} from './index.ts';

const mebibyte = 1024 ** 2;
const side = 10_000;

test('read: a picture of 100 megapixels under 1.5 GiB passes; under 256 MiB it is memory; a time limit of 1 s is timed_out [SR-P4-005]', () =>
  withReadChild(async ({ ask, root }) => {
    const large = blank(side, side);
    assert.equal(runLimits.memoryBytes, 1.5 * 1024 ** 3);
    const outcome = await ask(large);
    assert.equal(verdict(outcome), 'read 0');
    assert.ok(outcome.elapsedMs < 60_000);
    assert.equal(verdict(await ask(large, 'orient')), 'unoriented');

    for (const [mode, limit, reason] of [
      ['read', { memoryBytes: 256 * mebibyte }, 'memory'],
      ['orient', { memoryBytes: 256 * mebibyte }, 'memory'],
      ['read', { seconds: 1 }, 'timed_out'],
    ] as const) {
      assert.equal(verdict(await ask(large, mode, limit)), `failed: ${reason}`);
      assert.deepEqual(readdirSync(root), []);
    }
  }));

test('read: a page with too little memory for the engine is never told to have no words [SR-P4-005] [SR-P4-007]', () =>
  withReadChild(async ({ ask }) => {
    // Enough for the points and not for all that the engine makes of them.
    const large = blank(side, side);
    for (const megabytes of [400, 700, 1_000]) {
      const outcome = await ask(large, 'read', { memoryBytes: megabytes * mebibyte });
      assert.ok(!verdict(outcome).startsWith('read '), String(megabytes));
    }
  }));

test('read: a page of single points of ink is read within the time of a run [SR-P4-005]', () =>
  withReadChild(async ({ ask }) => {
    // Fifty million pieces of ink of a point each, and none of them is a word.
    const board: Page = blank(side, side);
    for (let row = 0; row < 2; row += 1) {
      for (let at = row; at < side; at += 2) {
        board.points.fill(0, (row * side + at) * 3, (row * side + at + 1) * 3);
      }
    }
    // The two rows again and again.
    for (let done = 2; done < side; done = Math.min(side, done * 2)) {
      board.points.copy(board.points, done * side * 3, 0, Math.min(done, side - done) * side * 3);
    }
    const { answer } = answered(await ask(board));
    assert.ok(answer.outcome === 'read');
    assert.deepEqual([answer.words, answer.inkShare], [0, 0.5]);
  }));

test('read: the engine takes one thread and one processor [ADR-009]', () =>
  withReadChild(async ({ folder, input, sandbox }) => {
    const { page } = clean();
    writeFileSync(input, page.points);
    // Starts the child as its own and measures it.
    const child = readChild();
    const [program = '', ...words] = child.program;
    const measure = join(folder, 'measure.py');
    writeFileSync(
      measure,
      `import json, os, resource, sys, time
source, output = sys.argv[1:]
began, most = time.monotonic(), 0
child = os.spawnve(os.P_NOWAIT, ${JSON.stringify(program)}, [sys.executable, *${JSON.stringify(words)}, source, output], {})
while os.waitpid(child, os.WNOHANG)[0] == 0:
    try:
        most = max(most, len(os.listdir(f'/proc/{child}/task')))
    except OSError:
        pass
    time.sleep(0.001)
wall = time.monotonic() - began
used = resource.getrusage(resource.RUSAGE_CHILDREN)
with open(output + '/measured', 'w') as file:
    json.dump([wall, used.ru_utime + used.ru_stime, most], file)
`,
    );
    const outcome = await sandbox.run(
      { ...child, program: [program, '-I', '-S', '-B', measure] },
      { input: { path: input, request: requestFor(page) }, limits: runLimits },
      async (outputDir) =>
        JSON.parse(await readFile(join(outputDir, 'measured'), 'utf8')) as number[],
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const [wall = 0, processor = 0, threads = 0] = outcome.answer;
    assert.equal(threads, 1);
    assert.ok(
      processor > 0.1 && processor <= 1.3 * wall,
      `${String(processor)} of ${String(wall)}`,
    );
  }));

test('read: the child needs no process and no thread beside its own [SR-P4-005]', () =>
  withReadChild(async ({ ask }) => {
    const { page } = clean();
    assert.equal(verdict(await ask(page, 'read', { processes: 4 })), 'read 40');
    assert.equal(verdict(await ask(page, 'orient', { processes: 4 })), 'oriented 0');
  }));
