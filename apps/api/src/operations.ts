import { fileOperations, type UploadPorts } from '@rcm/file-service';
import { noFilePorts } from './no-file-ports.ts';

/** The operations of a server: those of the files only with what they work with. */
export const operationsWith = (files: UploadPorts | null): readonly unknown[] => [
  ...(files === null ? [] : fileOperations(files)),
];

/**
 * All the operations of the product, for the release. Each module adds its own. The release
 * reads what they declare and runs none, so these have nothing to work with.
 */
export const operations = operationsWith(noFilePorts);
