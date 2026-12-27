import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { made, quietAfterInterruption, remove } from './removal.ts';

// Its input ends when the suite that started it does, also by force.
const [id = '', seconds = ''] = process.argv.slice(2);
await new Promise((resolve) => {
  process.stdin.on('end', resolve).on('error', resolve).resume();
  setTimeout(resolve, Number(seconds) * 1000);
});
const folders = readdirSync(tmpdir())
  .filter((name) => name.includes(`-${id}`))
  .map((name) => join(tmpdir(), name));
const suite = { ...made(process.env.CONTAINER_CLI ?? 'docker'), id, folders };
// A program that the suite had started may still be at work, and make one thing more.
remove([suite], quietAfterInterruption);
process.exit();
