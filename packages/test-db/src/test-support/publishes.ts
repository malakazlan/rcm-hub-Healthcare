import { containers } from '../deployed.ts';
import { committedCopy, publish, startRegistry } from '../index.ts';

// A suite that publishes without an end, for a test that interrupts it. The start of the
// names of what it makes comes from that test.
const suite = containers(process.env.TEST_PREFIX ?? '');
// It speaks as the tests of a suite do: when nobody reads it any more, it ends.
// eslint-disable-next-line rcm/log-calls -- a dot, which shows that the reader is there
setInterval(() => process.stdout.write('.'), 50);
const registry = await startRegistry(suite);
const copy = committedCopy(suite);
for (;;) {
  await publish(suite, copy, {
    RCM_REGISTRY: registry.address,
    RCM_IMAGE_PREFIX: `own/${suite.madeName('repository')}`,
    RCM_COMMIT: copy.commit,
    RCM_REGISTRY_USER: registry.user,
    RCM_REGISTRY_TOKEN: registry.token,
  });
}
