/**
 * Where an integration run may resume (CURSOR-1): the last position it settled, and how many failed records that
 * position is past.
 *
 * A change's cursor is opaque, and two things about it matter here. Records can share one (a timestamp), so "before this
 * record" is the last position that differs from the record's own. And a source may give none for a record (an atomic read
 * gives one only on its last): that record is then before whatever position comes next.
 */
import { isDeepStrictEqual } from 'node:util';

export interface RunPosition {
  /** What to save. The run's own starting cursor when nothing moved. */
  readonly cursor: unknown | null;
  /** The failed records this cursor is past: the next run won't see them again. */
  readonly passedOver: number;
}

export class RunCursor {
  private failed = 0;
  private latest: RunPosition;
  private earlier: RunPosition;

  constructor(start: unknown | null) {
    this.latest = { cursor: start, passedOver: 0 };
    this.earlier = this.latest;
  }

  /** A record is settled: processed, or failed on its own account. */
  settle(cursor: unknown, outcome: 'processed' | 'failed'): void {
    if (outcome === 'failed') this.failed++;
    if (cursor === null || cursor === undefined) return;
    if (!isDeepStrictEqual(cursor, this.latest.cursor)) this.earlier = this.latest;
    this.latest = { cursor, passedOver: this.failed };
  }

  /** The position after every record settled so far. */
  get position(): RunPosition {
    return this.latest;
  }

  /**
   * The position when nothing says what comes next (the source threw): before the last time settled, because a record
   * that was never read may share it (SYNC-TX-1).
   */
  get beforeLatest(): RunPosition {
    return this.earlier;
  }

  /** The position before a record that must be read again. */
  before(cursor: unknown): RunPosition {
    return isDeepStrictEqual(cursor, this.latest.cursor) ? this.earlier : this.latest;
  }
}
