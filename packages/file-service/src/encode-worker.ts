import { parentPort, workerData } from 'node:worker_threads';
import { blanked, png, reduced } from '@rcm/picture';
import type { PageToEncode } from './encode-page.ts';

const { picture, masks } = workerData as PageToEncode;
// White under the masks before anything else is made of it, in the smallest form that loses no
// point. In a buffer of its own, which can be given away.
const image = Uint8Array.from(png(reduced(blanked(picture, masks))));
parentPort?.postMessage(image, [image.buffer]);
