/**
 * Which keys a hard delete follows to reach a family child (FAM-1, `docs/specs/FAM-1.md`).
 *
 * A family child (`inherits:`) is two rows under one id. Its key points at its base, so deleting the base deletes the
 * child, and nothing goes the other way: a cascade that reaches the child by a key of its OWN (`part_of`, or a
 * `belongs_to` / to-one role with `on_delete: cascade`) leaves the base row behind. The generated repository takes those
 * base rows itself, following the steps derived here.
 *
 * Facts by entity name, from the YAML. The relations manifest prints them (`CASCADES`), the runtime walks them
 * (`baseRowsUnder`). Hygen-safe: its imports ship in the package's `files`.
 */

import { deriveRoleRelationships, type RoleDefinition } from '../../roles/derive.js';
import { inheritsOf } from '../../schema/inheritance.js';
import { onDeleteOf, type RelationshipOnDelete } from '../../schema/relationship-kinds.js';

/** One step down from a deleted row: the rows of `to` whose `key` names it go with it. */
export interface CascadeStep {
	/** The entity the step reaches. */
	readonly to: string;
	/** The column on `to` that names the deleted row; `id` from a family base to its child. */
	readonly key: string;
	/**
	 * Set when `to` is a family child reached by a key of its own: the base entity whose row, under the same id, the
	 * database does not take.
	 */
	readonly base?: string;
}

/** What this module reads of a definition; raw YAML and the parsed schema both fit. */
interface CascadeInput {
	readonly entity: { readonly name: string };
	readonly inherits?: Parameters<typeof inheritsOf>[0]['inherits'];
	readonly relationships?: Readonly<Record<string, CascadeRelationship>> | null;
	readonly roles?: Readonly<Record<string, RoleDefinition>> | null;
}

interface CascadeRelationship {
	readonly type: string;
	readonly target: string;
	readonly foreign_key?: string;
	readonly on_delete?: RelationshipOnDelete | null;
}

/** The keys on `def`'s own table whose target's delete takes `def`'s rows too, `inherits:` included. */
function cascadingKeysOf(def: CascadeInput): Array<{ target: string; step: CascadeStep }> {
	const base = inheritsOf(def)?.base;
	const keys: Array<{ target: string; step: CascadeStep }> = [];
	if (base !== undefined) keys.push({ target: base, step: { to: def.entity.name, key: 'id' } });
	for (const rel of [...Object.values(def.relationships ?? {}), ...Object.values(deriveRoleRelationships(def.roles))]) {
		if (onDeleteOf(rel) !== 'cascade' || !rel.foreign_key) continue;
		keys.push({ target: rel.target, step: { to: def.entity.name, key: rel.foreign_key, ...(base === undefined ? {} : { base }) } });
	}
	return keys;
}

/** Whether some entity's rows go when a row of `name` is deleted: what a rendered repository reads the walk for. */
export function isCascadeTarget(name: string, definitions: Iterable<CascadeInput>): boolean {
	for (const def of definitions) {
		if (cascadingKeysOf(def).some((key) => key.target === name)) return true;
	}
	return false;
}

/** Every step out of each entity, keyed by its name: what goes with one of its rows when that is deleted for good. */
export function cascadeSteps(definitions: Iterable<CascadeInput>): Map<string, CascadeStep[]> {
	const steps = new Map<string, CascadeStep[]>();
	for (const def of definitions) {
		for (const { target, step } of cascadingKeysOf(def)) steps.set(target, [...(steps.get(target) ?? []), step]);
	}
	return steps;
}

/** A row a delete starts from. `asBase`: it is the base row of one kind, so no other kind of it goes. */
export interface DeletedRow {
	readonly name: string;
	readonly asBase?: boolean;
}

/**
 * The entities a delete takes rows of, the ones it starts from included, each with a way there: from the start to itself.
 * The base row of a kind goes with the kind, and with it what hangs on that base, but none of its other kinds.
 */
export function takenWith(starts: Iterable<DeletedRow>, steps: ReadonlyMap<string, readonly CascadeStep[]>): Map<string, readonly string[]> {
	const taken = new Map<string, readonly string[]>();
	const whole = new Set<string>();
	// Each carries the way it came by itself, so a base reached as one kind and later whole gives its other kinds the later one.
	const queue: Array<{ name: string; asBase: boolean; way: readonly string[] }> = [];
	const take = (name: string, asBase: boolean, from: readonly string[]): readonly string[] => {
		const way = [...from, name];
		if (whole.has(name) || (asBase && taken.has(name))) return way;
		if (!asBase) whole.add(name);
		if (!taken.has(name)) taken.set(name, way);
		queue.push({ name, asBase, way });
		return way;
	};
	for (const { name, asBase } of starts) take(name, asBase === true, []);
	for (const { name, asBase, way } of queue) {
		for (const step of steps.get(name) ?? []) {
			// `id` is the key of a kind to its base, and of nothing else.
			if (asBase && step.key === 'id') continue;
			const there = take(step.to, false, way);
			if (step.base !== undefined) take(step.base, true, there);
		}
	}
	return taken;
}

/**
 * The steps out of each entity, keyed by its name: only those that take a `base`, or lead to one that does. An entity a
 * delete can't reach a family child from is absent, and its delete stays one statement. Sorted, so the order the
 * definitions come in changes nothing.
 */
export function deriveCascades(definitions: Iterable<CascadeInput>): Map<string, CascadeStep[]> {
	const steps = cascadeSteps(definitions);

	// The entities something under them takes a base from. A step that takes one counts by itself, so only the steps
	// that don't are followed; a pass that adds none ends it, whatever the cycles.
	const leads = new Set<string>();
	const worth = (step: CascadeStep) => step.base !== undefined || leads.has(step.to);
	for (let size = -1; size !== leads.size; ) {
		size = leads.size;
		for (const [from, out] of steps) if (out.some(worth)) leads.add(from);
	}

	const order = (step: CascadeStep) => `${step.to} ${step.key}`;
	return new Map(
		[...steps]
			.map(([from, out]): [string, CascadeStep[]] => [
				from,
				out.filter(worth).sort((a, b) => (order(a) < order(b) ? -1 : 1)),
			])
			.filter(([, out]) => out.length > 0)
			.sort(([a], [b]) => (a < b ? -1 : 1)),
	);
}
