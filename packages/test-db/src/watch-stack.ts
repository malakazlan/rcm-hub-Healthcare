import { setTimeout as pause } from 'node:timers/promises';
import { removeNamed } from './stack-project.ts';

// Its input ends when the suite that started it does, also by force.
const [name = '', seconds = ''] = process.argv.slice(2);
await new Promise((resolve) => {
  process.stdin.on('end', resolve).on('error', resolve).resume();
  setTimeout(resolve, Number(seconds) * 1000);
});
// A program that the suite had started may still be at work, and make one thing more.
for (let times = 0; times < 5; times += 1) {
  removeNamed(name);
  await pause(1000);
}
process.exit();
