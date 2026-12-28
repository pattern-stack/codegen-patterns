/** The one range a request asks for: from a byte on, or the last so many. */
export type AskedRange = { first: number; last: number } | { final: number };

/**
 * `null` for no range, one that doesn't read like a range, and several: a server may always answer those with the whole
 * file. Many small ranges in one request are also a known way to make a server work for nothing.
 */
export function rangeOf(header: string | null): AskedRange | null {
  const [, first = '', last = ''] = /^bytes=\s*(\d*)-(\d*)\s*$/i.exec(header ?? '') ?? [];
  if (first !== '') {
    const range = { first: whole(first), last: last === '' ? Number.MAX_SAFE_INTEGER : whole(last) };
    return range.last < range.first ? null : range;
  }
  return last === '' ? null : { final: whole(last) };
}

const whole = (digits: string) => Math.min(Number(digits), Number.MAX_SAFE_INTEGER);
