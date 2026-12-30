import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import type { PageToEncode } from './encode-worker.ts';

/**
 * The PNG of a picture, white under its masks, made in a thread of its own: the largest page
 * takes seconds, for which no other request may wait. The points go to that thread and are
 * gone here.
 */
export async function encodedPage(
  { picture, masks }: PageToEncode,
  thread = new URL('./encode-worker.ts', import.meta.url),
): Promise<Uint8Array> {
  const { points } = picture;
  // Only a whole buffer can be given away. A small one can be a piece of the buffer of others.
  const own = points.length === points.buffer.byteLength ? points : Uint8Array.from(points);
  const worker = new Worker(thread, {
    workerData: { picture: { ...picture, points: own }, masks } satisfies PageToEncode,
    transferList: [own.buffer as ArrayBuffer],
  });
  // An error in the thread, a lack of memory among them, is an error here.
  const [image] = (await Promise.race([
    once(worker, 'message'),
    once(worker, 'exit').then(() => {
      throw new Error('page.encoder_ended');
    }),
  ])) as [Uint8Array];
  return image;
}
