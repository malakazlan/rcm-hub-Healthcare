import { keysNotConnected, placeNotKnown, type UploadPorts } from '@rcm/file-service';
import { withCode } from './settings.ts';

const closed = (): never => {
  throw withCode('files.no_ports', 'an operation of the files was run without what it works with');
};

/** For operations of the files that are declared and never run: every use of these fails. */
export const noFilePorts: UploadPorts = {
  store: { put: closed, get: closed, head: closed, delete: closed, list: closed },
  keys: keysNotConnected,
  hashKeys: keysNotConnected,
  quarantine: {
    get directory() {
      return closed();
    },
    space: closed,
  },
  acceptedHashes: new Set(),
  whereFrom: placeNotKnown,
  logger: { info: closed, warn: closed, error: closed },
};
