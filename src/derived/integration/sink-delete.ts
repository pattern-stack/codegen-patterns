/**
 * What a delete at the source does to an entity's row (SYNC-DELETE-1): `integration.sink.delete`, its default, and the
 * values an entity's `soft_delete` rules out. The names are the runtime's (`base-classes/sink-delete.ts`).
 */

import type { SinkDelete } from '../../../runtime/base-classes/sink-delete.js';

export { SINK_DELETE_NAMES, type SinkDelete } from '../../../runtime/base-classes/sink-delete.js';

type Lifecycle = 'with_soft_delete' | 'without';

const lifecycleOf = (softDelete: boolean): Lifecycle => (softDelete ? 'with_soft_delete' : 'without');

export const DEFAULT_SINK_DELETE = { with_soft_delete: 'soft', without: 'hard' } as const satisfies Record<Lifecycle, SinkDelete>;

/** Why a written value is refused, with and without `soft_delete`; `null` where it is allowed. */
const REFUSED: Readonly<Record<SinkDelete, Readonly<Record<Lifecycle, string | null>>>> = {
	soft: {
		with_soft_delete: null,
		without: "'soft' marks the row, and there is no 'soft_delete' to mark it with: add the 'soft_delete' behavior, or write 'hard' or 'tombstone'",
	},
	hard: {
		with_soft_delete:
			"'hard' is refused with 'soft_delete': a row that a person deleted could then be deleted for good, and come back when the source sends it. Write 'soft' (the default), 'tombstone' or 'noop'",
		without: null,
	},
	tombstone: { with_soft_delete: null, without: null },
	noop: { with_soft_delete: null, without: null },
};

export const sinkDeleteRefusal = (written: SinkDelete, softDelete: boolean): string | null => REFUSED[written][lifecycleOf(softDelete)];

export const sinkDeleteOf = (written: SinkDelete | null | undefined, softDelete: boolean): SinkDelete =>
	written ?? DEFAULT_SINK_DELETE[lifecycleOf(softDelete)];
