/**
 * How a sync compares each key of a record (SYNC-DIFF-1, `docs/specs/SYNC-DIFF-1.md`): what is compared is what is
 * written. A key's comparison follows from its part in the write, and for a written field from its type. The default sink
 * prints the result (`default<E>Compares`); the runtime's `COMPARISONS` says what each word does.
 */

import type { Comparison } from '../../../runtime/subsystems/integration/integration-field-diff.protocol.js';
import { rowFor } from '../../../runtime/keyed-row.js';
import type { FieldType } from '../../schema/entity-definition.schema.js';

/** A written column, by its field's type. */
const BY_TYPE: Readonly<Record<FieldType, Comparison>> = {
	string: 'text',
	integer: 'value',
	decimal: 'decimal',
	boolean: 'boolean',
	uuid: 'uuid',
	// A day is its text.
	date: 'value',
	datetime: 'moment',
	json: 'json',
	// Stored in a text column.
	entity_ref: 'text',
	string_array: 'text',
	enum: 'text',
};

/**
 * A record key's part in the write:
 * - `field`: a column written from the record;
 * - `owner`: the column that names a user-tracked row's owner;
 * - `local_parent`: the local id of a parent that isn't synced;
 * - `not_written`: the id, the external id, a timestamp, the tenant, the local id of a synced parent, `exclude_fields`.
 */
export type RecordPart = 'field' | 'owner' | 'local_parent' | 'not_written';

const BY_PART: Readonly<Record<RecordPart, (type: FieldType) => Comparison>> = {
	field: (type) => rowFor('field type', BY_TYPE, type),
	owner: () => 'if_empty',
	local_parent: () => 'parent_id',
	not_written: () => 'not_compared',
};

/** The comparison of one key. `type` is read for a `field` alone. */
export function comparisonOf(part: RecordPart, type: string = 'string'): Comparison {
	return rowFor('record part', BY_PART, part)(type as FieldType);
}
