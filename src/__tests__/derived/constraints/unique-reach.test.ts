/** UNIQUE-1: whose rows a rule would have to be per, and what deletes them, on every way a row follows another. */

import { describe, expect, it } from 'bun:test';
import { uniqueReach } from '../../../derived/constraints/unique-reach';
import type { EntityDefinition } from '../../../schema/entity-definition.schema';

type Doc = Record<string, any>;
const entity = (name: string, extra: Doc = {}): Doc => ({ entity: { name, plural: `${name}s` }, fields: {}, ...extra });
const OWN = { behaviors: ['user_tracking'] };
const part = (name: string, of: string, extra: Doc = {}) =>
	entity(name, { relationships: { [of]: { type: 'part_of', target: of, foreign_key: `${of}_id`, inverse: `${name}s` } }, ...extra });
const SOFT = { behaviors: ['soft_delete'] };
const LIVES = { own: false, above: null };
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
		expect(reach('note', entity('note', OWN))).toEqual({ person: 'row', ownerKey: null, deleted: LIVES });
		expect(reach('line', part('line', 'note', OWN), entity('note', OWN))).toEqual({ person: 'row', ownerKey: 'note_id', deleted: LIVES });
	});

	it('nobody`s rows are `null`', () => {
		expect(reach('tag', entity('tag'))).toEqual({ person: null, ownerKey: null, deleted: LIVES });
		expect(reach('line', part('line', 'note'), entity('note'))).toEqual({ person: null, ownerKey: 'note_id', deleted: LIVES });
	});

	it('a part of a user`s row, and a part of a part, are `owner`', () => {
		const docs = [entity('note', OWN), part('line', 'note'), part('word', 'line')];
		expect(reach('line', ...docs)).toEqual({ person: 'owner', ownerKey: 'note_id', deleted: LIVES });
		expect(reach('word', ...docs)).toEqual({ person: 'owner', ownerKey: 'line_id', deleted: LIVES });
	});

	it('a kind of a user`s base is `elsewhere`', () => {
		expect(reach('memo', base('document', OWN), entity('memo', { inherits: 'document' }))).toEqual({ person: 'elsewhere', ownerKey: null, deleted: LIVES });
	});

	it('a kind that is a part of a user`s row is `owner`', () => {
		const docs = [base('item'), entity('note', OWN), part('clip', 'note', { inherits: 'item' })];
		expect(reach('clip', ...docs)).toEqual({ person: 'owner', ownerKey: 'note_id', deleted: LIVES });
	});

	it('a base whose kinds are parts of users` rows is `elsewhere`', () => {
		const docs = [base('item'), entity('note', OWN), part('clip', 'note', { inherits: 'item' })];
		expect(reach('item', ...docs)).toEqual({ person: 'elsewhere', ownerKey: null, deleted: LIVES });
	});
});

describe('uniqueReach: what deletes the rows', () => {
	const deleted = (name: string, ...docs: Doc[]) => reach(name, ...docs).deleted;

	it('the entity`s own soft_delete', () => {
		expect(deleted('tag', entity('tag', SOFT))).toEqual({ own: true, above: null });
	});

	it('a part of a soft-deleted row, and a part of a part, go with their `owner`, their own soft_delete or not', () => {
		const docs = [entity('note', SOFT), part('line', 'note'), part('word', 'line', SOFT)];
		expect(deleted('line', ...docs)).toEqual({ own: false, above: 'owner' });
		expect(deleted('word', ...docs)).toEqual({ own: true, above: 'owner' });
	});

	it('a kind of a soft-deleted base goes `elsewhere`', () => {
		expect(deleted('memo', base('document', SOFT), entity('memo', { inherits: 'document' }))).toEqual({ own: false, above: 'elsewhere' });
	});

	it('a kind that is a part goes with its `owner`; `elsewhere` wins when its base is soft-deleted too', () => {
		const docs = (kept: Doc) => [base('item', kept), entity('note', SOFT), part('clip', 'note', { inherits: 'item' })];
		expect(deleted('clip', ...docs({}))).toEqual({ own: false, above: 'owner' });
		expect(deleted('clip', ...docs(SOFT))).toEqual({ own: false, above: 'elsewhere' });
	});

	it('a base whose kinds are parts of soft-deleted rows goes `elsewhere`, its own soft_delete or not', () => {
		const docs = [base('item', SOFT), entity('note', SOFT), part('clip', 'note', { inherits: 'item' })];
		expect(deleted('item', ...docs)).toEqual({ own: true, above: 'elsewhere' });
	});
});
