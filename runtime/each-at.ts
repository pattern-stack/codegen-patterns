/**
 * Saving a list sent in one request (PART-4): the rows go one after the other, and what a row throws carries its place,
 * `lines.1`. `knownErrorAnswer` (`known-errors.ts`) is the one reader, so every way in says which row it was.
 * Framework-free.
 *
 * The place is kept beside the error, not in a wrapper: what was thrown is thrown on as it is, so its class, its `cause`
 * and `nonRetryable` still say what they said, and an error nobody knows stays the crash it was.
 */

const places = new WeakMap<object, string>();

/**
 * `fn` over `rows`, one at a time and in order: they share the transaction's one connection, and the first that fails
 * stops the rest. `list` is the request's key for them.
 */
export async function eachAt<R, T>(list: string, rows: readonly R[], fn: (row: R) => Promise<T>): Promise<T[]> {
  const results: T[] = [];
  for (const [index, row] of rows.entries()) {
    try {
      results.push(await fn(row));
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null) places.set(error, `${list}.${index}`);
      throw error;
    }
  }
  return results;
}

/** Where in the request the row was that threw `error`, or undefined when no row of a list did. */
export function placeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? places.get(error) : undefined;
}
