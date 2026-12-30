import { fileOperations, type UploadPorts } from '@rcm/file-service';
import { accessOperations } from './access-operations.ts';
import { noFilePorts } from './no-file-ports.ts';
import { noticeOperations } from './notice-operations.ts';
import { sessionOperations } from './session-operations.ts';

/** The operations of a server: those of the files only with what they work with. */
export const operationsWith = (files: UploadPorts | null): readonly unknown[] => [
  ...sessionOperations(),
  ...accessOperations(),
  ...noticeOperations(),
  ...(files === null ? [] : fileOperations(files)),
];

/**
 * All the operations of the product, for the release. Each module adds its own. The release
 * reads what they declare and runs none, so these have nothing to work with.
 */
export const operations = operationsWith(noFilePorts);
