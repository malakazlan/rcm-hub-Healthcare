import { parentPort, workerData } from 'node:worker_threads';
import { blanked, png, reduced, type Picture, type Rectangle } from '@rcm/picture';

/** What this thread is given. */
export interface PageToEncode {
  picture: Picture;
  masks: readonly Rectangle[];
}

const { picture, masks } = workerData as PageToEncode;
// White under the masks before anything else is made of it, in the smallest form that loses no
// point. In a buffer of its own, which can be given away.
const image = Uint8Array.from(png(reduced(blanked(picture, masks))));
parentPort?.postMessage(image, [image.buffer]);
