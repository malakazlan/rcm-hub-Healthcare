import { removeProject } from './stack-project.ts';

// Its input ends when the suite that started it does, also by force.
const [name = '', seconds = ''] = process.argv.slice(2);
const end = (): void => {
  removeProject(name);
  process.exit();
};
process.stdin.on('end', end).on('error', end).resume();
setTimeout(end, Number(seconds) * 1000);
