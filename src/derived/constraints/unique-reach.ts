/**
 * Whose rows a rule over an entity's table would have to be per (UNIQUE-1): the question a unique asks, which `whoseRows`
 * asks for a link. Read from the entity's own `user_tracking` and its scope (`scopeOfEntity`), so a part counts by its
 * owner, a kind by its base and a base by its kinds' owners.
 */

import { hasUserAxis, scopeOfEntity } from '../../emitters/relations/scope.js';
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
}

/** `set` is the whole entity set, as `scopeOfEntity` takes it. */
export function uniqueReach(name: string, set: Parameters<typeof scopeOfEntity>[1]): UniqueReach {
	const def = set.definitionOf(name)!;
	const owned = Object.values(def.relationships ?? {}).find((rel) => rel && ownsTarget(rel));
	const ownerKey = owned?.foreign_key ?? null;
	if (userColumnOf({ entity: def.entity, behaviors: def.behaviors ?? [] }) !== null) return { person: 'row', ownerKey };

	const scope = scopeOfEntity(name, set);
	if (hasUserAxis(scope?.ownerScope?.scope ?? null)) return { person: 'owner', ownerKey };
	const above = [scope?.baseScope?.scope ?? null, ...(scope?.children ?? []).map((child) => child.ownerScope.scope)];
	return { person: above.some((row) => hasUserAxis(row)) ? 'elsewhere' : null, ownerKey };
}
