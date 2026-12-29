import { test } from 'node:test';
import { containers } from '../deployed.ts';
import { stackSuite } from '../index.ts';

// A test process that would stay for ever: at a test that is never done, with a clean-up that
// fails, or because of a stack that nobody removed.
/* eslint-disable rcm/log-calls -- a word for the test that started this */
if (process.argv[2] === 'forgotten') {
  stackSuite('rcm-stk-forgotten');
  console.log('at work');
} else {
  void test('it is never done', async () => {
    const { makeFolder, makeVolume } = containers('rcm-stk-stays');
    makeVolume('left');
    console.log(`at work beside ${makeFolder()}.`);
    await new Promise((resolve) => setTimeout(resolve, 600_000));
  });
}
