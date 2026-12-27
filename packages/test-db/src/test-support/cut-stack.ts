import { stackSuite } from '../stack-project.ts';
import { sampleStack } from './sample-stack.ts';

// A suite that brings up a stack, says its name, and is then ended by force.
const suite = stackSuite('rcm-stk-cut');
sampleStack(suite);
// eslint-disable-next-line rcm/log-calls -- the name of an invented stack, for the test that started this
console.log(suite.name);
setInterval(() => undefined, 1000);
