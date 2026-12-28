/**
 * What a delete at the source does to a synced row (SYNC-DELETE-1, `docs/specs/SYNC-DELETE-1.md`): the names of
 * `integration.sink.delete`, which the entity schema reads too, and what a read says of a row that is deleted.
 *
 * It imports nothing.
 */

/** `soft`: the row is marked. `hard`: it is really deleted. `tombstone`: it loses its external id. `noop`: nothing. */
export const SINK_DELETE_NAMES = ['soft', 'hard', 'tombstone', 'noop'] as const;

export type SinkDelete = (typeof SINK_DELETE_NAMES)[number];

/** Who deleted a marked row: the sync, which `deleted_at_source` says, or somebody else. */
export type DeletedBy = 'source' | 'person';

/** A synced row as a read finds it: its record, and when and by whom it was deleted, or `null` for a row that wasn't. */
export interface Found<T> {
  readonly record: T;
  readonly deleted: { readonly at: Date; readonly by: DeletedBy } | null;
}
