/**
 * A relationship's name is printed as an object key (`relations.ts`, the shapes), so it must be a plain identifier:
 * `my-thing: r.one…` is not TypeScript. camelCase names stay allowed (NAME-1 §10 keys them as written).
 */
import { describe, expect, it } from 'bun:test';

import { EntityDefinitionSchema } from '../../schema/entity-definition.schema.js';

const belongsTo = { type: 'belongs_to', target: 'account', foreign_key: 'account_id' };

const issues = (relationships: object): string[] => {
	const result = EntityDefinitionSchema.safeParse({ entity: { name: 'contact', plural: 'contacts' }, fields: {}, relationships });
	return result.success ? [] : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
};

describe('relationship names', () => {
	it.each([
		['my-thing', 'my_thing'],
		['my thing', 'my_thing'],
		['2nd_owner', '_2nd_owner'],
	])('refuses `%s` and says to write `%s`', (name, instead) => {
		expect(issues({ [name]: belongsTo })).toEqual([
			`relationships.${name}: relationship '${name}' is not a plain identifier (letters, digits and '_', not starting with a digit): write '${instead}'`,
		]);
	});

	it.each(['myThing', 'billing_address_2', 'Owner', '_owner'])('accepts `%s`', (name) => {
		expect(issues({ [name]: belongsTo })).toEqual([]);
	});

	it('refuses an `inverse:` that is not one, since it names a relationship on the target', () => {
		const part = { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'line-items' };
		expect(issues({ order: part })).toEqual([
			"relationships.order.inverse: 'inverse: line-items' is not a plain identifier (letters, digits and '_', not starting with a digit): write 'line_items'",
		]);
		expect(issues({ order: { ...part, inverse: 'lineItems_2' } })).toEqual([]);
	});

	it('refuses two that hold their key in one column, and names both', () => {
		const second = { type: 'belongs_to', target: 'person', foreign_key: 'account_id' };
		expect(issues({ account: belongsTo, owner: second })).toEqual([
			"relationships.owner.foreign_key: 'account_id' already holds the key of relationship 'account', and one column can only point at one entity: give 'owner' a column of its own (foreign_key: owner_id)",
		]);
		expect(issues({ account: belongsTo, owner: { ...second, foreign_key: 'owner_id' } })).toEqual([]);
		// The other side's edge names a column of the other table.
		expect(issues({ account: belongsTo, notes: { type: 'has_many', target: 'note', foreign_key: 'account_id' } })).toEqual([]);
	});
});
