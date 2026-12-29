/** Waits for the work until the limit, in milliseconds, and says whether it ended by then. */
export async function within(limit: number, work: Promise<unknown>): Promise<boolean> {
  const over = Promise.withResolvers<false>();
  const timer = setTimeout(() => {
    over.resolve(false);
  }, limit);
  try {
    return await Promise.race([work.then(() => true), over.promise]);
  } finally {
    clearTimeout(timer);
  }
}
