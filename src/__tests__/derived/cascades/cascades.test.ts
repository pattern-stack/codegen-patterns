/**
 * `deriveCascades` (FAM-1): which keys a hard delete follows to reach a family child, whose base row the database's own
 * cascade leaves behind. Facts from the YAML, by entity name; the relations manifest prints them.
 */

import { describe, expect, it } from 'bun:test';

import { cascadeSteps, deriveCascades, isCascadeTarget, levelsUnder, takenWith } from '../../../derived/cascades';
import { EntityDefinitionSchema, type EntityDefinition } from '../../../schema/entity-definition.schema';

type Rel = Record<string, unknown>;

/** Built through the REAL schema, so a definition the parser would refuse can't pass here. */
function entity(name: string, relationships: Record<string, Rel> = {}, extra: Record<string, unknown> = {}): EntityDefinition {
	return EntityDefinitionSchema.parse({
		entity: { name, plural: `${name}s`, ...(extra['patterns'] ? { patterns: extra['patterns'] } : {}) },
		fields: { note: { type: 'string', required: true }, ...((extra['fields'] as object) ?? {}) },
		relationships,
		...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'fields' && k !== 'patterns')),
	});
}

const base = (name: string, kinds: string[], relationships: Record<string, Rel> = {}) =>
	entity(name, relationships, {
		discriminator: 'kind',
		fields: { kind: { type: 'enum', choices: kinds, required: true } },
	});
const child = (name: string, of: string, relationships: Record<string, Rel> = {}) =>
	entity(name, relationships, { inherits: of });

const partOf = (target: string, inverse: string): Rel => ({ type: 'part_of', target, foreign_key: `${target}_id`, inverse });
const belongsTo = (target: string, onDelete?: string): Rel => ({
	type: 'belongs_to',
	target,
	foreign_key: `${target}_id`,
	nullable: true,
	...(onDelete === undefined ? {} : { on_delete: onDelete }),
});

const ITEM = base('item', ['photo', 'scan', 'text']);

/** A plain object, so an entity with no steps is visibly absent. */
const cascades = (...definitions: EntityDefinition[]) => Object.fromEntries(deriveCascades(definitions));

describe('deriveCascades', () => {
	it('an owner of a family child steps to it, naming the base row that has to go too', () => {
		expect(cascades(ITEM, entity('roll'), child('photo', 'item', { roll: partOf('roll', 'photos') }))).toEqual({
			roll: [{ to: 'photo', key: 'roll_id', base: 'item' }],
		});
	});

	it('a link one side owns is a step as any other part is; one neither side owns is none (PART-3)', () => {
		const links = (owner: Rel) =>
			cascades(
				ITEM,
				entity('roll'),
				entity('person'),
				entity('credit', { roll: owner, person: belongsTo('person') }, {
					unique_indexes: [{ fields: ['roll_id', 'person_id'], natural_key: true, nulls_not_distinct: true }],
				}),
				child('photo', 'item', { credit: partOf('credit', 'photos') }),
			);
		const below = { credit: [{ to: 'photo', key: 'credit_id', base: 'item' }] };
		expect(links(partOf('roll', 'credits'))).toEqual({ ...below, roll: [{ to: 'credit', key: 'roll_id' }] });
		expect(links(belongsTo('roll'))).toEqual(below);
	});

	it('follows a chain of owners, each level its own step', () => {
		expect(
			cascades(
				ITEM,
				entity('shelf'),
				entity('roll', { shelf: partOf('shelf', 'rolls') }),
				child('photo', 'item', { roll: partOf('roll', 'photos') }),
			),
		).toEqual({
			roll: [{ to: 'photo', key: 'roll_id', base: 'item' }],
			shelf: [{ to: 'roll', key: 'shelf_id' }],
		});
	});

	it('a `belongs_to` steps only with `on_delete: cascade`', () => {
		const scanWith = (onDelete?: string) =>
			cascades(ITEM, entity('scanner'), child('scan', 'item', { scanner: belongsTo('scanner', onDelete) }));
		expect(scanWith('cascade')).toEqual({ scanner: [{ to: 'scan', key: 'scanner_id', base: 'item' }] });
		for (const other of [undefined, 'restrict', 'set_null', 'no_action']) expect(scanWith(other)).toEqual({});
	});

	it('a to-one role steps as the `belongs_to` it is', () => {
		const photo = entity('photo', {}, {
			inherits: 'item',
			roles: { taker: { target: 'person', cardinality: 'one', on_delete: 'cascade' } },
		});
		expect(cascades(ITEM, entity('person'), photo)).toEqual({
			person: [{ to: 'photo', key: 'taker_person_id', base: 'item' }],
		});
	});

	it('drops every step that leads to no family child', () => {
		expect(
			cascades(
				ITEM,
				child('photo', 'item'),
				entity('tag', { item: partOf('item', 'tags') }),
				entity('order'),
				entity('line', { order: partOf('order', 'lines') }),
			),
		).toEqual({});
	});

	it('a base steps to its child (one id, no base of its own to take) when more hangs under the child', () => {
		const part = base('part', ['words'], { item: belongsTo('item', 'cascade') });
		expect(
			cascades(
				ITEM,
				child('photo', 'item'),
				entity('transcript', { photo: partOf('photo', 'transcripts') }),
				part,
				child('words', 'part', { transcript: belongsTo('transcript', 'cascade') }),
			),
		).toEqual({
			item: [{ to: 'photo', key: 'id' }],
			photo: [{ to: 'transcript', key: 'photo_id' }],
			transcript: [{ to: 'words', key: 'transcript_id', base: 'part' }],
		});
	});

	it('a base that owns a family child of another family steps to it', () => {
		const mark = base('mark', ['sticker']);
		const sticker = child('sticker', 'mark', { item: partOf('item', 'stickers') });
		expect(cascades(ITEM, mark, sticker, entity('roll'), child('photo', 'item', { roll: partOf('roll', 'photos') }))).toEqual({
			item: [{ to: 'sticker', key: 'item_id', base: 'mark' }],
			roll: [{ to: 'photo', key: 'roll_id', base: 'item' }],
		});
	});

	it('a plain owner steps to a family child that is reached only through a base row it takes', () => {
		// folder → album (plain) → item, a BASE reached by its own key: the database takes the photo row by itself, so no
		// step names a `base`; what hangs under the item still has to be found.
		const item = base('item', ['photo'], { album: belongsTo('album', 'cascade') });
		const mark = base('mark', ['sticker']);
		const sticker = child('sticker', 'mark', { item: partOf('item', 'stickers') });
		expect(cascades(entity('album'), item, child('photo', 'item'), mark, sticker)).toEqual({
			album: [{ to: 'item', key: 'album_id' }],
			item: [{ to: 'sticker', key: 'item_id', base: 'mark' }],
		});
	});

	it('a self-reference is one step, and the derivation ends', () => {
		const folder = entity('folder', { parent: { ...belongsTo('folder', 'cascade'), foreign_key: 'parent_id' } });
		expect(cascades(ITEM, folder, child('photo', 'item', { folder: partOf('folder', 'photos') }))).toEqual({
			folder: [
				{ to: 'folder', key: 'parent_id' },
				{ to: 'photo', key: 'folder_id', base: 'item' },
			],
		});
	});

	it('two keys to one child are two steps', () => {
		const photo = child('photo', 'item', { roll: partOf('roll', 'photos'), stock: belongsTo('stock', 'cascade') });
		expect(cascades(ITEM, entity('roll'), entity('stock'), photo)).toEqual({
			roll: [{ to: 'photo', key: 'roll_id', base: 'item' }],
			stock: [{ to: 'photo', key: 'stock_id', base: 'item' }],
		});
	});

	it('reads the same whatever order the definitions come in', () => {
		const set = [
			ITEM,
			entity('shelf'),
			entity('roll', { shelf: partOf('shelf', 'rolls') }),
			child('photo', 'item', { roll: partOf('roll', 'photos') }),
			child('scan', 'item', { roll: belongsTo('roll', 'cascade') }),
		];
		const forward = JSON.stringify([...deriveCascades(set)]);
		expect(JSON.stringify([...deriveCascades([...set].reverse())])).toBe(forward);
	});
});

describe('takenWith — what goes in one delete', () => {
	const cascade = (target: string) => ({ [target]: { type: 'belongs_to', target, foreign_key: `${target}_id`, on_delete: 'cascade' } });
	const taken = (defs: EntityDefinition[], ...starts: Array<{ name: string; asBase?: boolean }>) => Object.fromEntries(takenWith(starts, cascadeSteps(defs)));

	it('is every row a cascading key brings, each with the way there; a restrict brings none', () => {
		const defs = [entity('a'), entity('b', cascade('a')), entity('c', cascade('b')), entity('d', { a: { type: 'belongs_to', target: 'a', foreign_key: 'a_id' } })];
		expect(taken(defs, { name: 'a' })).toEqual({ a: ['a'], b: ['a', 'b'], c: ['a', 'b', 'c'] });
	});

	it('takes the base row of a kind it reaches, and what hangs on that base, but none of its other kinds', () => {
		const defs = [entity('page'), base('asset', ['photo', 'clip']), entity('photo', cascade('page'), { inherits: 'asset' }), entity('clip', {}, { inherits: 'asset' }), entity('tag', cascade('asset'))];
		expect(taken(defs, { name: 'page' })).toEqual({ page: ['page'], photo: ['page', 'photo'], asset: ['page', 'photo', 'asset'], tag: ['page', 'photo', 'asset', 'tag'] });
		// A base deleted by itself takes whichever kind it is.
		expect(taken(defs, { name: 'asset' })).toEqual({ asset: ['asset'], photo: ['asset', 'photo'], clip: ['asset', 'clip'], tag: ['asset', 'tag'] });
		expect(taken(defs, { name: 'asset', asBase: true })).toEqual({ asset: ['asset'], tag: ['asset', 'tag'] });
	});

	it('takes every kind of a base that is reached as one kind first and by itself later, and ends on a circle', () => {
		const defs = [entity('page', cascade('tag')), base('asset', ['photo', 'clip'], cascade('tag')), entity('photo', cascade('page'), { inherits: 'asset' }), entity('clip', {}, { inherits: 'asset' }), entity('tag', cascade('asset'))];
		expect(Object.keys(taken(defs, { name: 'page' })).sort()).toEqual(['asset', 'clip', 'page', 'photo', 'tag']);
	});

	it('gives a kind the way its base came whole, not the way another kind took that base', () => {
		const defs = [entity('page'), entity('photo', cascade('page'), { inherits: 'asset' }), base('asset', ['photo', 'clip'], cascade('page')), entity('clip', {}, { inherits: 'asset' })];
		const ways = taken(defs, { name: 'page' });
		expect(ways['asset']).toEqual(['page', 'photo', 'asset']);
		expect(ways['clip']).toEqual(['page', 'asset', 'clip']);
	});
});

describe('levelsUnder — how far down one delete takes each entity', () => {
	const cascade = (...targets: string[]) =>
		Object.fromEntries(targets.map((target) => [target, { type: 'belongs_to', target, foreign_key: `${target}_id`, on_delete: 'cascade' }]));
	const levels = (name: string, defs: EntityDefinition[]) => Object.fromEntries(levelsUnder(name, cascadeSteps(defs)));

	it('counts by the shortest way down', () => {
		const defs = [entity('a'), entity('b', cascade('a')), entity('c', cascade('b')), entity('d', cascade('c', 'a'))];
		expect(levels('a', defs)).toEqual({ a: 0, b: 1, d: 1, c: 2 });
		expect(levels('b', defs)).toEqual({ b: 0, c: 1, d: 2 });
	});

	// shelf ─ roll ─ photo, a kind of item; tag hangs on item.
	const family = [
		entity('shelf'),
		entity('roll', cascade('shelf')),
		base('item', ['photo', 'clip']),
		entity('photo', cascade('roll'), { inherits: 'item' }),
		entity('clip', {}, { inherits: 'item' }),
		entity('tag', cascade('item')),
		entity('mark', cascade('photo')),
	];

	it("puts the base row of a kind reached by its own key half a step down, and the kind under that", () => {
		expect(levels('shelf', family)).toEqual({ shelf: 0, item: 0.5, roll: 1, photo: 1.5, tag: 1.5, mark: 2.5 });
	});

	it("deletes a kind by its base's row, and takes no other kind of it", () => {
		expect(levels('photo', family)).toEqual({ item: 0, photo: 1, tag: 1, mark: 2 });
	});

	it('takes every kind of a base that is deleted by itself', () => {
		expect(levels('item', family)).toEqual({ item: 0, photo: 1, clip: 1, tag: 1, mark: 2 });
	});

	it('ends on a circle', () => {
		expect(levels('a', [entity('a', cascade('b')), entity('b', cascade('a'))])).toEqual({ a: 0, b: 1 });
	});
});

describe('isCascadeTarget — whose repository reads the walk', () => {
	const set = [
		ITEM,
		child('photo', 'item', { roll: partOf('roll', 'photos'), stock: belongsTo('stock') }),
		entity('roll'),
		entity('stock'),
		entity('order'),
		entity('line', { order: partOf('order', 'lines') }),
	];
	it('is any entity a cascading key names, whether or not a family child is under it today', () => {
		expect(['item', 'roll', 'order'].map((name) => isCascadeTarget(name, set))).toEqual([true, true, true]);
	});
	it('is not one that is only referred to, or that nothing names', () => {
		expect(['stock', 'line', 'photo'].map((name) => isCascadeTarget(name, set))).toEqual([false, false, false]);
	});
});
