/** The result, or undefined when it throws: a value to log may hold a getter that does. */
export function safely<Result>(get: () => Result): Result | undefined {
  try {
    return get();
  } catch {
    return undefined;
  }
}
