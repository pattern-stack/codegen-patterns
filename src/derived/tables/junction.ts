/**
 * One junction's table, from its YAML: every column it has, in the order the table declares them, and its primary key
 * (SYNC-4). The feeds (`src/derived/sync/`) and the semantic model (`src/emitters/semantic/`) read it; the table itself is
 * printed by `templates/junction/new/entity.ejs.t`, which a test holds to this list.
 *
 * Pure: it reads the parsed definition and no file.
 */

import { hasIdentityRole, type JunctionDefinition } from '../../schema/junction-definition.schema.js';
import { deriveFieldFacts } from '../columns/fields.js';
import { fieldColumn } from './columns.js';
import type { ColumnKind } from './types.js';

export interface JunctionColumn {
	/** The SQL column name. */
	readonly name: string;
	/**
	 * What made it: an end's key, the identity role (`role` with `choices:`), a declared field, or one of the columns a
	 * junction has unless its YAML opts out (`is_primary:`, `temporal:`, `sourced:`, `timestamps:`).
	 */
	readonly origin: 'end' | 'role' | 'field' | 'is_primary' | 'temporal' | 'sourced' | 'timestamps';
	readonly kind: ColumnKind;
	/** An array of `kind` (`string_array`). */
	readonly isArray: boolean;
	readonly nullable: boolean;
	/** The allowed values of an `enum` column; `null` for any other kind. */
	readonly choices: readonly string[] | null;
	/**
	 * An `instant` keeps its time zone; `null` for any other kind. `project`: a time column the junction has by itself,
	 * which follows the project's `behaviors.timezone`.
	 */
	readonly withTimezone: boolean | 'project' | null;
}

export interface JunctionTable {
	readonly columns: readonly JunctionColumn[];
	/** A junction has no `id`: its key is the two ends' keys, and its identity role when it has one. */
	readonly primaryKey: readonly string[];
}

/** What a column a junction has by itself holds: the text of `templates/junction/new/entity.ejs.t`, as facts. */
const of = (kind: ColumnKind, nullable: boolean, choices: readonly string[] | null = null) =>
	({ kind, nullable, choices, isArray: false, withTimezone: kind === 'instant' ? ('project' as const) : null });

export function junctionTable(def: JunctionDefinition): JunctionTable {
	const fields = def.fields ?? {};
	const role = hasIdentityRole(fields) ? fields.role : null;
	const own = (origin: JunctionColumn['origin'], name: string, facts: ReturnType<typeof of>): JunctionColumn => ({ name, origin, ...facts });
	const optional = (origin: 'is_primary' | 'temporal' | 'sourced' | 'timestamps', ...columns: [string, ReturnType<typeof of>][]) =>
		def[origin] === false ? [] : columns.map(([name, facts]) => own(origin, name, facts));

	const key = [
		...def.between.map((end) => own('end', `${end}_id`, of('uuid', false))),
		...(role ? [own('role', 'role', of('enum', false, role.choices ?? null))] : []),
	];
	// The declared fields, by the derivation the template's column chains are printed from.
	const declared = Object.fromEntries(Object.entries(fields).filter(([name]) => !(role && name === 'role')));
	return {
		columns: [
			...key,
			...optional('is_primary', ['is_primary', of('boolean', false)]),
			...optional('temporal', ['started_at', of('instant', true)], ['ended_at', of('instant', true)]),
			...optional('sourced', ['sourced_from', of('string', true)], ['confidence', of('decimal', true)], ['matched_at', of('instant', true)]),
			...deriveFieldFacts(declared, def.between.join('_'), null).map((facts): JunctionColumn => {
				const { name, kind, isArray, nullable, choices, withTimezone } = fieldColumn(facts);
				return { name, origin: 'field', kind, isArray, nullable, choices, withTimezone };
			}),
			...optional('timestamps', ['created_at', of('instant', false)], ['updated_at', of('instant', false)]),
		],
		primaryKey: key.map((column) => column.name),
	};
}
