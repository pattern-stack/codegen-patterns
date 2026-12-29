/**
 * A column declared twice. The generated table has one key per column, the camelCase of its name, so a second column
 * under a key replaces the first without a word. `addedColumns` is the list of what codegen adds from one entity's own
 * YAML; `doubledColumnIssues` refuses what the entity declares on top of it. The tenant column needs the project's
 * config and a family child needs its base, so `resolveTenancy` (`tenancy.ts`) and R4 (`validate-inheritance.ts`) ask
 * the same of those two.
 *
 * A declaration under the exact name is left to the column's reader where one takes it (a declared `user_id` or `id`,
 * custom fields' `entity_type`), or to the refusal that already names it (a version's columns, a `match:` column, a key
 * on `entity_type`, two keys on one column).
 */

import { getBehavior } from '../behaviors/index.js';
import { isSynced } from '../derived/integration/synced.js';
import type { BehaviorConfig } from '../behaviors/types.js';
import { camelCase } from '../config/file-naming.js';
import { resolvedBehaviorNames, resolveImpliedBehaviors } from '../patterns/implied-behaviors.js';
import { deriveRoleRelationships, type RoleDefinition } from '../roles/derive.js';
import { matchPairsOf } from './inheritance.js';
import { holdsKey, isVersionOf } from './relationship-kinds.js';
import { VERSION_COLUMNS } from './versions.js';

type DeclaredBy = 'field' | 'key' | 'match';

export interface DoubledColumnsInput {
	entity?: { name?: string; pattern?: string | null; patterns?: string[] | null } | null;
	behaviors?: BehaviorConfig[] | null;
	fields?: Readonly<Record<string, unknown>> | null;
	relationships?: Readonly<
		Record<
			string,
			{ type?: string; foreign_key?: string; match?: readonly string[] | Readonly<Record<string, string>> | null } | null | undefined
		>
	> | null;
	roles?: unknown;
	defines_custom_fields?: unknown;
}

export interface AddedColumn {
	readonly column: string;
	/** Who adds it, as a message names it. */
	readonly owner: string;
	/** What can be taken away besides the declaration. */
	readonly without: string | null;
	/** What may declare the column under this very name and not be refused here. */
	readonly taken: readonly DeclaredBy[];
	/**
	 * Asked over the whole set, not of the file alone: whether the column is there can take a behavior that an app's
	 * pattern implies, and patterns are loaded after the files are first read.
	 */
	readonly overTheSet?: true;
}

/** Every column codegen adds to the table from this YAML alone. */
export function addedColumns(def: DoubledColumnsInput): AddedColumn[] {
	const added: AddedColumn[] = [{ column: 'id', owner: "the primary key 'id'", without: null, taken: ['field', 'match'] }];
	const implied = resolveImpliedBehaviors(def.entity ?? {});
	const explicit = resolvedBehaviorNames(def.behaviors ?? [], {});
	for (const name of resolvedBehaviorNames(def.behaviors ?? [], def.entity ?? {})) {
		const byPattern = implied.includes(name) && !explicit.includes(name);
		const via = byPattern ? ` (implied by pattern: ${def.entity?.pattern ?? def.entity?.patterns?.join(', ')})` : '';
		for (const field of getBehavior(name)?.fields ?? []) {
			added.push({
				column: field.name,
				owner: `the '${field.name}' column of the '${name}' behavior${via}`,
				without: byPattern ? 'the pattern' : `the '${name}' behavior`,
				taken: field.declarable ? ['field', 'key', 'match'] : ['match'],
			});
		}
	}
	// SYNC-DELETE-1: a synced entity with `soft_delete` keeps who deleted a row.
	const entity = def.entity;
	if (entity?.name && resolvedBehaviorNames(def.behaviors ?? [], entity).includes('soft_delete') && isSynced({ ...entity, name: entity.name })) {
		added.push({ column: 'deleted_at_source', owner: "the 'deleted_at_source' column that a synced entity with 'soft_delete' has", without: "the 'soft_delete' behavior", taken: ['match'], overTheSet: true });
	}
	if (Object.values(def.relationships ?? {}).some((rel) => rel && isVersionOf(rel as { type: string }))) {
		for (const c of VERSION_COLUMNS) {
			added.push({ column: c.name, owner: `the '${c.name}' column that version_of brings`, without: null, taken: ['field', 'key', 'match'] });
		}
	}
	if (def.defines_custom_fields !== undefined) {
		added.push({ column: 'entity_type', owner: "the 'entity_type' column that defines_custom_fields brings", without: null, taken: ['field', 'key', 'match'] });
	}
	return added;
}

interface Declared {
	readonly column: string;
	readonly by: DeclaredBy;
	readonly what: string;
	readonly path: (string | number)[];
}

/** The columns the entity names itself: its fields, the keys of its relationships and roles, and what a `match:` derives. */
export function declaredColumns(def: DoubledColumnsInput): Declared[] {
	const declared: Declared[] = Object.keys(def.fields ?? {}).map((name) => ({
		column: name,
		by: 'field',
		what: `the field '${name}'`,
		path: ['fields', name],
	}));
	const roles = deriveRoleRelationships(def.roles as Record<string, RoleDefinition> | undefined);
	const relationships = [
		...Object.entries(def.relationships ?? {}).map(([name, rel]) => ({ name, rel, at: 'relationships', called: 'relationship' })),
		...Object.entries(roles).map(([name, rel]) => ({ name, rel, at: 'roles', called: 'role' })),
	];
	for (const { name, rel, at, called } of relationships) {
		if (!rel || !holdsKey(rel as { type: string }) || !rel.foreign_key) continue;
		declared.push({ column: rel.foreign_key, by: 'key', what: `the key '${rel.foreign_key}' of ${called} '${name}'`, path: [at, name] });
	}
	const own = new Set(declared.map((d) => d.column));
	for (const [name, rel] of Object.entries(def.relationships ?? {})) {
		for (const [local] of rel ? matchPairsOf(rel) : []) {
			if (own.has(local)) continue;
			own.add(local);
			declared.push({ column: local, by: 'match', what: `the column '${local}' of the match: of relationship '${name}'`, path: ['relationships', name, 'match'] });
		}
	}
	return declared;
}

/** What one file declares on top of what codegen adds; with `overTheSet`, only what is asked over the whole set. */
export function doubledColumnIssues(def: DoubledColumnsInput, overTheSet = false): { path: (string | number)[]; message: string }[] {
	const entity = def.entity?.name;
	const added = addedColumns(def);
	const issues: { path: (string | number)[]; message: string }[] = [];
	const first = new Map<string, Declared>();
	for (const d of declaredColumns(def)) {
		const prop = camelCase(d.column);
		const by = added.find((a) => camelCase(a.column) === prop);
		if (by !== undefined && !(by.column === d.column && by.taken.includes(d.by))) {
			if ((by.overTheSet ?? false) !== overTheSet) continue;
			const twice =
				by.column === d.column ? `'${d.column}' would be on the table twice` : `'${by.column}' and '${d.column}' both become the key '${prop}'`;
			const remove = `${by.column === d.column ? 'Remove' : 'Rename or remove'} ${d.what}${by.without === null ? '' : `, or remove ${by.without}`}`;
			issues.push({ path: d.path, message: `'${entity}': ${twice}: ${d.what} declares it, and ${by.owner} is added by codegen. ${remove}.` });
			continue;
		}
		if (overTheSet) continue;
		const other = first.get(prop);
		if (other === undefined) first.set(prop, d);
		else if (other.column !== d.column) {
			issues.push({
				path: d.path,
				message: `'${entity}': ${other.what} and ${d.what} both become the key '${prop}', so the table would have one of them. Rename or remove one.`,
			});
		}
	}
	return issues;
}
