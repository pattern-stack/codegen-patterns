/**
 * A thrown value as text, for `domain_events.error` and the log lines of the bus: an error's name and message, or a
 * plain object's `message`, else its `code`. Never throws.
 *
 * A query error of Drizzle (`Failed query: … params: …`) repeats the statement's values, so it is read as its `cause`;
 * where its text was copied into another message, everything from `Failed query:` on is cut, the statement included, for
 * a value can be written into it. Found by shape: a class check would miss a second copy of the package.
 *
 * Postgres repeats the value it could not read in a data exception (class 22: `invalid input syntax for type uuid: "…"`),
 * so where the chain holds one, what is quoted is cut.
 */
export function failureReason(err: unknown, depth = 0): string {
  try {
    const text = textOf(err, depth).replace(/Failed query:[\s\S]*/, 'Failed query');
    // From the first quote to the last: a value may hold quotes and line breaks of its own.
    return isDataException(err) ? text.replace(/"[\s\S]*"/, '"…"') : text;
  } catch {
    return 'a thrown value that cannot be read as text';
  }
}

/** How far a chain of causes, or of errors inside errors, is followed. */
const MAX_DEPTH = 8;

function textOf(err: unknown, depth: number): string {
  let current = err;
  for (let step = 0; step < MAX_DEPTH && isQueryError(current); step += 1) {
    current = current.cause ?? new Error('Failed query');
  }
  if (isQueryError(current)) return 'Error: Failed query';

  if (current instanceof AggregateError && current.message === '' && depth < MAX_DEPTH) {
    return `${current.name}: ${current.errors.map((e) => failureReason(e, depth + 1)).join('; ')}`;
  }
  if (current instanceof Error) return `${current.name}: ${current.message}`;

  const thrown = current as { message?: unknown; code?: unknown } | null | undefined;
  if (typeof thrown?.message === 'string') return thrown.message;
  if (typeof thrown?.code === 'string' || typeof thrown?.code === 'number') return String(thrown.code);
  return String(current);
}

/** Whether `err`, or a cause of it, is Postgres's class 22. */
function isDataException(err: unknown): boolean {
  let current = err;
  for (let step = 0; step < MAX_DEPTH && current !== null && typeof current === 'object'; step += 1) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string' && /^22[0-9A-Z]{3}$/.test(code)) return true;
    current = cause;
  }
  return false;
}

function isQueryError(err: unknown): err is { cause?: unknown } {
  const e = err as { query?: unknown } | null | undefined;
  // `params` is there and `undefined` unless the app's client sets Drizzle's `paramsInErrors`.
  return typeof e?.query === 'string' && 'params' in e;
}

/**
 * `text` as a Postgres text column takes it, at most `maxLength` long: without NULs, each lone surrogate replaced by
 * U+FFFD, and not cut between the two halves of a pair.
 */
export function storableText(text: string, maxLength: number): string {
  // With the `u` flag a pair is one code point, so the class matches lone surrogates alone.
  const whole = text.replace(/\u0000/g, '').replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  return whole.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '');
}
