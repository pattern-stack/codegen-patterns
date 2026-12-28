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
 * How far down a hard delete of one `name` row takes rows of each entity it reaches, by the shortest way: the order Postgres
 * checks its keys in. A `restrict` or `no_action` key from a row one whole step or more below the row it names can refuse
 * the delete. This is the soonest the row that is NAMED can go; {@link deepestUnder} is the latest the row that refers can.
 *
 * 0 is the row the statement deletes, and each cascading key after it is one more. The base row of a family child that a
 * key of the child's own leads to goes in the same statement (FAM-1), deleted after the row itself: its keys are checked
 * after the row's own cascades have run and before anything further, so it is at a half. A kind is deleted by its base's
 * row, so it is 1 from its own delete.
 *
 * A base has rows of several sorts, and each leads to its own kinds: the row the statement starts from to the deleted kind
 * only, a row at the half step to the kinds with a key of their own, and a row taken by the base's own owner to any kind.
 */
export function levelsUnder(name: string, steps: ReadonlyMap<string, readonly CascadeStep[]>): Map<string, number> {
	// `id` is the key of a kind to its base, and of nothing else.
	const baseOf = new Map<string, string>();
	for (const [from, out] of steps) for (const { to, key } of out) if (key === 'id') baseOf.set(to, from);
	const base = baseOf.get(name);
	const taken = takenWith([{ name }, ...(base === undefined ? [] : [{ name: base, asBase: true }])], steps);

	interface Rows {
		readonly entity: string;
		readonly level: number;
		/** For a base's rows: the kinds they are rows of. */
		readonly isOf: (kind: string) => boolean;
	}
	const found = new Map<string, Rows>();
	const add = (id: string, rows: Rows) => {
		if (!found.has(id)) found.set(id, rows);
	};
	const any = () => true;
	add('start', { entity: base ?? name, level: 0, isOf: base === undefined ? any : (kind) => kind === name });
	const keyed = new Set([...taken.keys()].flatMap((from) => (steps.get(from) ?? []).filter((s) => s.base !== undefined).map((s) => s.to)));
	for (const kind of keyed) add(`half ${baseOf.get(kind)}`, { entity: baseOf.get(kind)!, level: 0.5, isOf: (k) => keyed.has(k) });
	// A map walks what is added to it while it is walked, in the order added: the lowest level first.
	for (const { entity, level, isOf } of found.values()) {
		for (const { to, key } of steps.get(entity) ?? []) {
			// `taken` leaves out what this delete doesn't reach.
			if (!taken.has(to) || (key === 'id' && !isOf(to))) continue;
			add(`whole ${to}`, { entity: to, level: level + 1, isOf: any });
		}
	}

	const levels = new Map<string, number>();
	for (const { entity, level } of found.values()) if (!levels.has(entity)) levels.set(entity, level);
	return levels;
}

/**
 * The latest a row of each entity can be taken by a hard delete of one `name` row, through the steps given (ownership: a
 * part's key, and a base to its kinds). Entities the delete can't reach that way are absent. A row may belong to the delete
 * by one of its keys only, the others naming rows outside it, so this is the longest way down, with one exception: the
 * base row of a kind reached by the kind's own key is in the delete's statement (FAM-1), at a half step. No other base row
 * is: one that goes by its own owner's key goes as deep as that owner puts it, and its kind a step further.
 */
export function deepestUnder(name: string, steps: ReadonlyMap<string, readonly CascadeStep[]>): Map<string, number> {
	const owners = new Map<string, string[]>();
	const baseOf = new Map<string, string>();
	const kindsOf = new Map<string, string[]>();
	const add = (map: Map<string, string[]>, key: string, value: string) => map.set(key, [...(map.get(key) ?? []), value]);
	for (const [from, out] of steps) {
		for (const { to, key } of out) {
			// `id` is the key of a kind to its base, and of nothing else.
			if (key !== 'id') add(owners, to, from);
			else {
				baseOf.set(to, from);
				add(kindsOf, from, to);
			}
		}
	}
	const start = baseOf.get(name);
	const depths = new Map<string, number>();
	/** By the entity's own `part_of`: a step under its owner. */
	const owned = (entity: string): number => Math.max(-Infinity, ...(owners.get(entity) ?? []).map((owner) => depth(owner) + 1));
	const depth = (entity: string): number => {
		const known = depths.get(entity);
		if (known !== undefined) return known;
		// A cycle of parts is P3's to say; here it only has to end.
		depths.set(entity, -Infinity);
		const base = baseOf.get(entity);
		const started = entity === name ? (start === undefined ? 0 : 1) : entity === start ? 0 : -Infinity;
		let found: number;
		if (base === undefined) {
			const named = (kindsOf.get(entity) ?? []).some((kind) => owned(kind) > -Infinity);
			found = Math.max(started, owned(entity), named ? 0.5 : -Infinity);
		} else {
			const own = owned(entity);
			// By its own key, its base row is in the statement, so it goes no later than a step after that.
			found = Math.max(started, own > -Infinity ? Math.min(own, 1.5) : -Infinity, owned(base) + 1);
		}
		depths.set(entity, found);
		return found;
	};

	const every = new Set([name, ...(start === undefined ? [] : [start]), ...owners.keys(), ...baseOf.keys(), ...kindsOf.keys()]);
	return new Map([...every].map((entity): [string, number] => [entity, depth(entity)]).filter(([, found]) => found > -Infinity));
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
