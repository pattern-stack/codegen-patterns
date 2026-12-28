/**
 * Whose rows a rule over an entity's table would have to be per, and what deletes them (UNIQUE-1): the question a unique
 * asks, the first half of which `whoseRows` asks for a link. Read from the entity's own `user_tracking` and its scope (`scopeOfEntity`), so a part counts by its
 * owner, a kind by its base and a base by its kinds' owners.
 */

import { behaviorNames, hasDeletedAxis, hasUserAxis, scopeOfEntity } from '../../emitters/relations/scope.js';
import { ownsTarget } from '../../schema/relationship-kinds.js';
import { userColumnOf } from '../../schema/user-column.js';

export interface UniqueReach {
	/**
	 * `'row'`: the entity's own `user_tracking`, whose column a rule gains. `'owner'`: no column, and the `part_of` owner's
	 * rows are one person's, at any depth. `'elsewhere'`: only through the base (a kind) or the kinds' owners (a base).
	 * `null`: the rows are nobody's.
	 */
	readonly person: 'row' | 'owner' | 'elsewhere' | null;
	/** The column of the `part_of` key, when the entity is a part. */
	readonly ownerKey: string | null;
	/**
	 * How a row goes. `own`: the entity's own `soft_delete`, whose `deleted_at` a rule's rows are told apart by. `above`:
	 * it goes with a row it follows: `'owner'` through the `part_of` owner, `'elsewhere'` through the base or the kinds'
	 * owners, which wins.
	 */
	readonly deleted: { readonly own: boolean; readonly above: 'owner' | 'elsewhere' | null };
}

/** `set` is the whole entity set, as `scopeOfEntity` takes it. */
export function uniqueReach(name: string, set: Parameters<typeof scopeOfEntity>[1]): UniqueReach {
	const def = set.definitionOf(name)!;
	const owned = Object.values(def.relationships ?? {}).find((rel) => rel && ownsTarget(rel));
	const ownerKey = owned?.foreign_key ?? null;
	const scope = scopeOfEntity(name, set);
	const byOwner = scope?.ownerScope?.scope ?? null;
	const elsewhere = [scope?.baseScope?.scope ?? null, ...(scope?.children ?? []).map((child) => child.ownerScope.scope)];
	const deleted: UniqueReach['deleted'] = {
		own: behaviorNames(def).has('soft_delete'),
		above: elsewhere.some((row) => hasDeletedAxis(row)) ? 'elsewhere' : hasDeletedAxis(byOwner) ? 'owner' : null,
	};
	const person: UniqueReach['person'] =
		userColumnOf({ entity: def.entity, behaviors: def.behaviors ?? [] }) !== null
			? 'row'
			: hasUserAxis(byOwner)
				? 'owner'
				: elsewhere.some((row) => hasUserAxis(row))
					? 'elsewhere'
					: null;
	return { person, ownerKey, deleted };
}
