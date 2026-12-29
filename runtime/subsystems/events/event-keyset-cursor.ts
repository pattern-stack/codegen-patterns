/**
 * Keyset (seek) cursor codec for `IEventReadPort.listEvents` (OBS-LIST-1).
 *
 * The list is ordered `occurred_at DESC, seq DESC`: newest first, and the events
 * of one moment in the reverse of the order they were published (EVENT-ORDER-1).
 * The cursor encodes the `(occurredAt, seq)` of the last row on the previous
 * page so the next page seeks with
 * `WHERE (occurred_at, seq) < (cursorOccurredAt, cursorSeq)`.
 *
 * The cursor is opaque to consumers: a base64url-encoded JSON tuple. Shape
 * is an implementation detail — never parse it outside this module.
 *
 * Mirrors the jobs keyset codec; kept separate because the events subsystem
 * must not depend on `runtime/subsystems/jobs/`.
 */

export interface EventKeyset {
  occurredAt: Date;
  /** A `bigint` column: it travels as a string of digits, which loses none. */
  seq: bigint;
}

/** The largest value a `bigint` column holds. */
const MAX_SEQ = BigInt('9223372036854775807');

/** Default page size when `limit` is omitted. */
export const DEFAULT_EVENT_LIST_LIMIT = 50;
/** Hard upper bound on page size. */
export const MAX_EVENT_LIST_LIMIT = 200;

/** Clamp a caller-supplied `limit` into `[1, MAX_EVENT_LIST_LIMIT]`. */
export function clampEventLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return DEFAULT_EVENT_LIST_LIMIT;
  }
  const floored = Math.floor(limit);
  if (floored < 1) return 1;
  if (floored > MAX_EVENT_LIST_LIMIT) return MAX_EVENT_LIST_LIMIT;
  return floored;
}

export function encodeEventCursor(keyset: EventKeyset): string {
  const tuple = [keyset.occurredAt.toISOString(), String(keyset.seq)];
  return Buffer.from(JSON.stringify(tuple), 'utf8').toString('base64url');
}

/**
 * Decode an opaque cursor back into its `(occurredAt, seq)` keyset. Returns
 * `null` for malformed input so user-supplied garbage is treated as "start
 * from the beginning" rather than throwing.
 */
export function decodeEventCursor(cursor: string): EventKeyset | null {
  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [iso, seq] = parsed;
    if (typeof iso !== 'string' || typeof seq !== 'string') return null;
    if (!/^\d{1,19}$/.test(seq) || BigInt(seq) > MAX_SEQ) return null;
    const occurredAt = new Date(iso);
    if (Number.isNaN(occurredAt.getTime())) return null;
    return { occurredAt, seq: BigInt(seq) };
  } catch {
    return null;
  }
}
