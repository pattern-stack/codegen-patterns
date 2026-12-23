/**
 * One junction's table, from its YAML: every column it has, in the order the table declares them, and its primary key
 * (SYNC-4). The feeds (`src/derived/sync/`) and the semantic model (`src/emitters/semantic/`) read it; the table itself is
 * printed by `templates/junction/new/entity.ejs.t`, which a test holds to this list.
 *
 * Pure: it reads the parsed definition and no file.
 */

import { hasIdentityRole, type JunctionDefinition } from '../../schema/junction-definition.schema.js';

export interface JunctionColumn {
	/** The SQL column name. */
	readonly name: string;
	/**
	 * What made it: an end's key, the identity role (`role` with `choices:`), a declared field, or one of the columns a
	 * junction has unless its YAML opts out (`is_primary:`, `temporal:`, `sourced:`, `timestamps:`).
	 */
	readonly origin: 'end' | 'role' | 'field' | 'is_primary' | 'temporal' | 'sourced' | 'timestamps';
}

export interface JunctionTable {
	readonly columns: readonly JunctionColumn[];
	/** A junction has no `id`: its key is the two ends' keys, and its identity role when it has one. */
	readonly primaryKey: readonly string[];
}

export function junctionTable(def: JunctionDefinition): JunctionTable {
	const fields = def.fields ?? {};
	const role = hasIdentityRole(fields);
	const of = (origin: JunctionColumn['origin'], ...names: string[]): JunctionColumn[] => names.map((name) => ({ name, origin }));
	const optional = (origin: 'is_primary' | 'temporal' | 'sourced' | 'timestamps', ...names: string[]) => (def[origin] === false ? [] : of(origin, ...names));

	const key = [...of('end', ...def.between.map((end) => `${end}_id`)), ...(role ? of('role', 'role') : [])];
	return {
		columns: [
			...key,
			...optional('is_primary', 'is_primary'),
			...optional('temporal', 'started_at', 'ended_at'),
			...optional('sourced', 'sourced_from', 'confidence', 'matched_at'),
			...of('field', ...Object.keys(fields).filter((name) => !(role && name === 'role'))),
			...optional('timestamps', 'created_at', 'updated_at'),
		],
		primaryKey: key.map((column) => column.name),
	};
}
