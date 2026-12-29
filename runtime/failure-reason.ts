/**
 * A thrown value as text, for `domain_events.error`, a sync's log rows and the log lines: an error's name and message,
 * or a plain object's `message`, else its `code`, with Postgres's SQLSTATE at the end when the chain holds one:
 * `error: deadlock detected (40P01)`. `named: false` leaves the error's name off (the sync's log). Never throws.
 *
 * A query error of Drizzle (`Failed query: … params: …`) repeats the statement's values, so it is read as its `cause`;
 * where its text was copied into another message, everything from `Failed query:` on is cut, the statement included, for
 * a value can be written into it. Found by shape: a class check would miss a second copy of the package.
 *
 * Postgres repeats the value it could not read in a data exception (class 22: `invalid input syntax for type uuid: "…"`),
 * so where the chain holds one, what is quoted is cut, in any of the marks its languages quote with.
 */
export function failureReason(err: unknown, options: { readonly named?: boolean } = {}): string {
  const text = failureText(err, options);
  try {
    const refused = sqlStateOf(err);
    return refused === null ? text : `${text} (${refused.code})`;
  } catch {
    return text;
  }
}

/** {@link failureReason} without the SQLSTATE, for a line that says the code with the table and constraint itself. */
export function failureText(err: unknown, { named = true }: { readonly named?: boolean } = {}, depth = 0): string {
  try {
    const text = textOf(err, named, depth).replace(/Failed query:[\s\S]*/, 'Failed query');
    return sqlStateOf(err)?.code.startsWith('22') ? withoutQuoted(text) : text;
  } catch {
    return 'a thrown value that cannot be read as text';
  }
}

/** The marks a Postgres message quotes a value with, opening and closing: English, German, French and others. */
const QUOTES: Readonly<Record<string, string>> = { '"': '"', '»': '«', '«': '»', '„': '“' };

/** From the first opening mark to the last of its closing ones: a value may hold quotes and line breaks of its own. */
function withoutQuoted(text: string): string {
  const from = text.search(new RegExp(`[${Object.keys(QUOTES).join('')}]`));
  if (from < 0) return text;
  const open = text[from]!;
  const close = QUOTES[open]!;
  const to = text.lastIndexOf(close);
  return to > from ? `${text.slice(0, from)}${open}…${text.slice(to)}` : `${text.slice(0, from)}${open}…`;
}

/** The error Postgres itself returned, under whatever wrapped it: only that has a SQLSTATE, five characters with a digit in them (`EPIPE` is the socket's). `null`: none did. */
export function sqlStateOf(err: unknown): { code: string; message?: string; where?: unknown; table?: unknown } | null {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_DEPTH && current !== null && typeof current === 'object'; depth += 1) {
    const { code } = current as { code?: unknown };
    if (typeof code === 'string' && /^(?=.*\d)[0-9A-Z]{5}$/.test(code)) return current as { code: string };
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** How far a chain of causes, or of errors inside errors, is followed. */
const MAX_DEPTH = 8;

function textOf(err: unknown, named: boolean, depth: number): string {
  let current = err;
  for (let step = 0; step < MAX_DEPTH && isQueryError(current); step += 1) {
    current = current.cause ?? new Error('Failed query');
  }
  if (isQueryError(current)) return named ? 'Error: Failed query' : 'Failed query';

  if (current instanceof AggregateError && current.message === '' && depth < MAX_DEPTH) {
    const each = current.errors.map((e) => failureText(e, { named }, depth + 1)).join('; ');
    return named ? `${current.name}: ${each}` : each;
  }
  if (current instanceof Error) {
    return named ? `${current.name}: ${current.message}` : current.message || current.name;
  }

  const thrown = current as { message?: unknown; code?: unknown } | null | undefined;
  if (typeof thrown?.message === 'string') return thrown.message;
  if (typeof thrown?.code === 'string' || typeof thrown?.code === 'number') return String(thrown.code);
  return String(current);
}

/** A query error of Drizzle, by its shape. */
export function isQueryError(err: unknown): err is { cause?: unknown } {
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

/**
 * `value` with every text in it, keys too, as {@link storableText} makes it, for a `jsonb` column: Postgres refuses half
 * a character there, where a text column written by Node takes U+FFFD. Only arrays and plain objects are walked: a
 * `Date`, say, is returned as it is.
 */
export function storableValue<T>(value: T): T {
  if (typeof value === 'string') return storableText(value, value.length) as T;
  if (Array.isArray(value)) return value.map(storableValue) as T;
  if (value === null || typeof value !== 'object') return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [storableValue(key), storableValue(v)])) as T;
}
