import { containers } from '../deployed.ts';
import { image } from '../image.ts';
import { startServer } from '../index.ts';

// A process that is ended while it starts a container, of the kind its argument names. The
// start of the names of what it makes comes from the test that runs it, and so does the
// program it starts them with.
const suite = containers(process.env.TEST_PREFIX ?? '');
const work = (): Promise<void> => new Promise(() => undefined);
// It speaks as the tests of a suite do: when nobody reads it any more, it ends.
// eslint-disable-next-line rcm/log-calls -- a dot, which shows that the reader is there
setInterval(() => process.stdout.write('.'), 50);

switch (process.argv[2]) {
  case 'once':
    suite.once([], image, ['true']);
    break;
  case 'once, and then its own clean-up':
    suite.once([], image, ['true']);
    // Before this process hears the signal that cut the line above off.
    suite.removeAll();
    break;
  case 'start':
    suite.start('late', [], image, 'sleep', '300');
    break;
  case 'volume':
    suite.makeVolume('late');
    break;
  case 'deployed':
    await suite.asDeployed('late', [], image, ['sleep', '300'], work);
    break;
  case 'server':
    startServer();
    break;
}
