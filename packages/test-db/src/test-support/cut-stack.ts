import { composeProject } from '../stack-project.ts';

// A suite that brings up a stack, says its name, and is then ended by force.
const [prefix = '', file = ''] = process.argv.slice(2);
const { SAMPLE_IMAGE = '', SAMPLE_NETWORK = '' } = process.env;
const project = composeProject(prefix, file, { SAMPLE_IMAGE, SAMPLE_NETWORK });
const up = project.compose('up', '--detach');
if (up.status !== 0) throw new Error(up.stderr);
// eslint-disable-next-line rcm/log-calls -- the name of an invented stack, for the test that started this
console.log(project.name);
setInterval(() => undefined, 1000);
