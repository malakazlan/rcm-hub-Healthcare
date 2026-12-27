import { stackSuite } from '../stack-project.ts';
import { sampleStack } from './sample-stack.ts';

// A suite that brings up a stack, says what is in all of its names, and is then ended by force.
const suite = stackSuite('rcm-stk-cut');
sampleStack(suite);
// eslint-disable-next-line rcm/log-calls -- the random part of an invented stack's names, for the test that started this
console.log(suite.id);
setInterval(() => undefined, 1000);
