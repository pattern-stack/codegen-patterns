/** UNIQUE-1: whose rows a rule would have to be per, on every way a row can be one person's. */

import { describe, expect, it } from 'bun:test';
import { uniqueReach } from '../../../derived/constraints/unique-reach';
import type { EntityDefinition } from '../../../schema/entity-definition.schema';

type Doc = Record<string, any>;
const entity = (name: string, extra: Doc = {}): Doc => ({ entity: { name, plural: `${name}s` }, fields: {}, ...extra });
const OWN = { behaviors: ['user_tracking'] };
const part = (name: string, of: string, extra: Doc = {}) =>
	entity(name, { relationships: { [of]: { type: 'part_of', target: of, foreign_key: `${of}_id`, inverse: `${name}s` } }, ...extra });
const base = (name: string, extra: Doc = {}) => entity(name, { discriminator: 'kind', ...extra });

const reach = (name: string, ...docs: Doc[]) => {
	const definitions = new Map(docs.map((d) => [d.entity.name as string, d as unknown as EntityDefinition]));
	return uniqueReach(name, {
		definitions: () => definitions.values(),
		definitionOf: (n) => definitions.get(n),
		pluralOf: (n) => definitions.get(n)?.entity.plural,
		tenancyColumn: 'tenant_id', tablePrefix: '',
	});
};

describe('uniqueReach', () => {
	it('the entity`s own user_tracking is `row`, a part`s included', () => {
		expect(reach('note', entity('note', OWN))).toEqual({ person: 'row', ownerKey: null });
		expect(reach('line', part('line', 'note', OWN), entity('note', OWN))).toEqual({ person: 'row', ownerKey: 'note_id' });
	});

	it('nobody`s rows are `null`', () => {
		expect(reach('tag', entity('tag'))).toEqual({ person: null, ownerKey: null });
		expect(reach('line', part('line', 'note'), entity('note'))).toEqual({ person: null, ownerKey: 'note_id' });
	});

	it('a part of a user`s row, and a part of a part, are `owner`', () => {
		const docs = [entity('note', OWN), part('line', 'note'), part('word', 'line')];
		expect(reach('line', ...docs)).toEqual({ person: 'owner', ownerKey: 'note_id' });
		expect(reach('word', ...docs)).toEqual({ person: 'owner', ownerKey: 'line_id' });
	});

	it('a kind of a user`s base is `elsewhere`', () => {
		expect(reach('memo', base('document', OWN), entity('memo', { inherits: 'document' }))).toEqual({ person: 'elsewhere', ownerKey: null });
	});

	it('a kind that is a part of a user`s row is `owner`', () => {
		const docs = [base('item'), entity('note', OWN), part('clip', 'note', { inherits: 'item' })];
		expect(reach('clip', ...docs)).toEqual({ person: 'owner', ownerKey: 'note_id' });
	});

	it('a base whose kinds are parts of users` rows is `elsewhere`', () => {
		const docs = [base('item'), entity('note', OWN), part('clip', 'note', { inherits: 'item' })];
		expect(reach('item', ...docs)).toEqual({ person: 'elsewhere', ownerKey: null });
	});
});
