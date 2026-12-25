/**
 * The user column — the ONE statement of which column says whose row it is, for an entity with the `user_tracking`
 * behavior (USER-1): the behavior's own field, `user_id`.
 *
 * The behavior adds it, exactly as if the YAML had said `user_id: { type: uuid, required: true, index: true }`, with no
 * foreign key: the users table is the app's, as the tenants table is. An entity may declare it instead, as a field or
 * as a `belongs_to`'s key, and then keeps its own type, foreign key and nullability, and gains the index: every scoped
 * read filters on it.
 *
 * `fieldsWithUserColumn` is what a reader of an entity's fields starts from (the backend's locals, the sink's input, the
 * natural-key rule), so the table, the response, a finder's type and an event's payload have the column with no rule of
 * their own. `userColumnOf` is for what must not write it: a request body, and the columns a sync copies through.
 *
 * Imports only the shipped `src/` tree: the hygen prompts import it from there.
 */

import { getBehavior } from '../behaviors/index.js';
import { resolvedBehaviorNames } from '../patterns/implied-behaviors.js';
import { holdsKey } from './relationship-kinds.js';
import type { TenancyEntityInput } from './tenancy.js';

/** The types a declared `user_id` may have: sign-in providers use both. */
const USER_ID_TYPES: ReadonlySet<string> = new Set(['uuid', 'string']);

/** The behavior's own field. */
const USER_FIELD = getBehavior('user_tracking')!.fields[0]!;

/** The column `user_tracking` fills with whoever makes the row. */
export const USER_COLUMN: string = USER_FIELD.name;

/** The user column's name and property key, or `null` when the entity's rows belong to no user. */
export function userColumnOf(
	def: Pick<TenancyEntityInput, 'entity' | 'behaviors'>,
): { readonly column: string; readonly prop: string } | null {
	if (!resolvedBehaviorNames(def.behaviors ?? [], def.entity ?? {}).includes('user_tracking')) return null;
	return { column: USER_COLUMN, prop: USER_FIELD.camelName };
}

/** An entity's fields, its user column among them. Throws, naming the entity, for a declared one that can't hold a user id. */
export function fieldsWithUserColumn<F extends { type?: string }>(
	entityName: string,
	def: Pick<TenancyEntityInput, 'entity' | 'behaviors' | 'relationships'> & {
		readonly fields?: Readonly<Record<string, F | null | undefined>> | null;
	},
): Record<string, F> {
	const fields = (def.fields ?? {}) as Record<string, F>;
	const user = userColumnOf(def);
	if (user === null) return fields;
	const declared = fields[user.column];
	const type = declared?.type ?? 'uuid';
	if (!USER_ID_TYPES.has(type)) {
		throw new Error(
			`[codegen] '${entityName}': user_tracking reads the field '${user.column}' it declares, but that is type: ${type}. ` +
				`Declare it 'type: uuid' or 'type: string', or leave it out and the behavior adds it.`,
		);
	}
	// A belongs_to's key takes its nullability from the relationship.
	const isKey = Object.values(def.relationships ?? {}).some(
		(rel) => rel && holdsKey(rel) && rel.foreign_key === user.column,
	);
	const base = declared ?? (isKey ? {} : { required: true });
	return { ...fields, [user.column]: { ...base, type, index: true } as unknown as F };
}
