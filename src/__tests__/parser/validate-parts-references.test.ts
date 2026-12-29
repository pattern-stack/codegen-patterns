/**
 * P8 — a reference between two rows one delete of an owner takes, where the row that refers sits further down than the row
 * it names, must be `cascade` or `set_null`: a `restrict` or `no_action` one can stop the owner's delete. A part's
 * reference to another row of its owner's kind is left to hold: that owner's own delete doesn't count.
 *
 * The models are one owner, `order`, with parts at each depth. Each case adds references to a clean set; the same pair is
 * tried both ways round. What Postgres does with the shape runs in `test/scaffold/tests/parts-references.test.ts`.
 */

import { describe, expect, it } from 'bun:test';

import { transformToEntity } from '../../parser/load-entities';
import { validateParts } from '../../parser/validate-parts';
import { validateVersions } from '../../parser/validate-versions';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { definitionsOf, parseRaw, type RawYaml } from './inheritance-family';

const entity = (name: string, rest: RawYaml = {}): RawYaml => ({ entity: { name, plural: `${name}s` }, fields: {}, ...rest });
const partOf = (owner: string, inverse: string): RawYaml => ({ type: 'part_of', target: owner, foreign_key: `${owner}_id`, inverse });
const part = (name: string, owner: string, rest: RawYaml = {}): RawYaml =>
	entity(name, { ...rest, relationships: { [owner]: partOf(owner, `${name}s`), ...rest.relationships } });
const refers = (target: string, over: RawYaml = {}): RawYaml => ({ type: 'belongs_to', target, foreign_key: `${target}_ref`, ...over });

/**
 * order (0) ─ order_line (1), shipment (1) ─ shipment_line (2) ─ serial (3)
 */
const ORDERS = (): RawYaml[] => [
	entity('order'),
	part('order_line', 'order'),
	part('shipment', 'order'),
	part('shipment_line', 'shipment'),
	part('serial', 'shipment_line'),
];

/** `raws` with references added: `{ holder: { name: relationship } }`. */
function withRefs(raws: RawYaml[], refs: Record<string, Record<string, RawYaml>>): RawYaml[] {
	for (const [holder, added] of Object.entries(refs)) {
		const raw = raws.find((r) => r.entity.name === holder)!;
		raw.relationships = { ...raw.relationships, ...added };
	}
	return raws;
}

const parsed = (raws: RawYaml[]) => raws.map((r, i) => parseRaw(r, `${i}.yaml`));
const messages = (raws: RawYaml[]): string[] => validateParts(parsed(raws), { tenancyColumn: 'tenant_id', definitions: definitionsOf(raws) }).map((i) => i.message);
const one = (holder: string, target: string, over: RawYaml = {}): string[] =>
	messages(withRefs(ORDERS(), { [holder]: { other: refers(target, over) } }));

describe('P8: where the row that refers sits', () => {
	it('at the same level as the row it names: nothing, either way round', () => {
		expect(one('shipment', 'order_line')).toEqual([]);
		expect(one('order_line', 'shipment')).toEqual([]);
	});

	it('higher than the row it names: nothing; the same pair the other way round is refused', () => {
		expect(one('order_line', 'shipment_line')).toEqual([]);
		expect(one('shipment_line', 'order_line')).toEqual([
			"P8 — 'shipment_line.relationships.other': deleting an 'order' deletes both rows, and this 'restrict' can stop it. " +
				"Write 'on_delete: cascade': deleting an 'order_line' then deletes the 'shipment_line' rows that name it.",
		]);
	});

	it('two or more levels down is refused; the other way round is not', () => {
		expect(one('serial', 'order_line')).toEqual([expect.stringContaining("'serial.relationships.other': deleting an 'order'")]);
		expect(one('order_line', 'serial')).toEqual([]);
	});

	it('no_action is refused as restrict is', () => {
		expect(one('shipment_line', 'order_line', { on_delete: 'no_action' })).toEqual([expect.stringContaining("this 'no_action' can stop it")]);
		expect(one('shipment_line', 'order_line', { on_delete: 'restrict' })).toHaveLength(1);
	});

	it('cascade and set_null are fine at any level', () => {
		expect(one('serial', 'order_line', { on_delete: 'cascade' })).toEqual([]);
		expect(one('serial', 'order_line', { on_delete: 'set_null', nullable: true })).toEqual([]);
	});

	it('set_null is offered only where the reference is optional', () => {
		expect(one('serial', 'order_line')[0]).not.toContain('set_null');
		expect(one('serial', 'order_line', { nullable: true })[0]).toContain("Or 'on_delete: set_null': they stay, without it.");
		// The column's `nullable:` alone doesn't let the relationship write set_null.
		const fromField = withRefs(ORDERS(), { serial: { other: refers('order_line') } });
		fromField.find((r) => r.entity.name === 'serial')!.fields = { order_line_ref: { type: 'uuid', nullable: true } };
		expect(messages(fromField)[0]).toContain("Or 'on_delete: set_null' with 'nullable: true'");
	});

	it('a reference that may cross tenants loses that to cascade', () => {
		expect(one('serial', 'order_line', { cross_tenant: true })[0]).toContain("Remove 'cross_tenant: true' and write 'on_delete: cascade'");
	});

	it("an entity's reference to its own kind of row is at one level: nothing", () => {
		expect(one('order_line', 'order_line', { nullable: true })).toEqual([]);
		expect(one('serial', 'serial', { nullable: true })).toEqual([]);
		expect(one('order', 'order', { nullable: true })).toEqual([]);
	});

	it('a row further down that refers to an owner is refused, and the owner that refers to a part is not', () => {
		expect(one('shipment_line', 'order')).toEqual([expect.stringContaining("deleting an 'order' deletes both rows")]);
		expect(one('order', 'shipment_line', { nullable: true })).toEqual([]);
	});

	it('a reference out of the owner, or into it from outside, is left alone', () => {
		const out = withRefs([...ORDERS(), entity('product')], { serial: { product: refers('product') } });
		expect(messages(out)).toEqual([]);
		const into = withRefs([...ORDERS(), entity('invoice'), part('invoice_line', 'invoice')], {
			invoice_line: { serial: refers('serial') },
		});
		expect(messages(into)).toEqual([]);
	});

	it('the row that refers is counted by ownership alone: a written cascade may name a row outside the delete', () => {
		// The serial also cascades from an order: perhaps another one, so it may go three steps down.
		const raws = withRefs(ORDERS(), {
			serial: { order: refers('order', { on_delete: 'cascade', nullable: true }), other: refers('order_line') },
		});
		expect(messages(raws)).toEqual([expect.stringContaining("'serial.relationships.other': deleting an 'order'")]);
	});

	it('the row it names is counted at its soonest, a written cascade included', () => {
		expect(one('shipment_line', 'serial', { nullable: true })).toEqual([]);
		const raws = withRefs(ORDERS(), {
			serial: { order: refers('order', { on_delete: 'cascade' }) },
			shipment_line: { other: refers('serial') },
		});
		expect(messages(raws)).toEqual([expect.stringContaining("'shipment_line.relationships.other': deleting an 'order'")]);
	});

	it('a row an owner takes only by a written cascade is not one of its rows', () => {
		const raws = withRefs([...ORDERS(), entity('invoice')], {
			invoice: { order: refers('order', { on_delete: 'cascade' }), of: refers('order', { foreign_key: 'of_ref' }) },
		});
		expect(messages(raws)).toEqual([]);
	});

	it("an owner with soft_delete is never deleted, so its delete doesn't count; one above it that is deleted does", () => {
		const soft = (raws: RawYaml[], ...names: string[]) => {
			for (const raw of raws) if (names.includes(raw.entity.name)) raw.behaviors = ['soft_delete'];
			return raws;
		};
		const refs = { shipment_line: { other: refers('order_line') } };
		expect(messages(soft(withRefs(ORDERS(), refs), 'order'))).toEqual([]);
		const lower = { serial: { other: refers('shipment') } };
		expect(messages(soft(withRefs(ORDERS(), lower), 'shipment'))).toEqual([expect.stringContaining("deleting an 'order'")]);
		expect(messages(soft(withRefs(ORDERS(), lower), 'shipment', 'order'))).toEqual([]);
	});

	it('set_null is not offered on a reference with match:, which refuses it', () => {
		const [said] = one('serial', 'order_line', { nullable: true, match: { title: 'title' } });
		expect(said).toContain("Write 'on_delete: cascade'");
		expect(said).not.toContain('set_null');
	});

	it('a role that holds a key is a reference: written under roles:', () => {
		const roles = (over: RawYaml): RawYaml[] => {
			const raws = ORDERS();
			raws.find((r) => r.entity.name === 'serial')!.roles = { picked: { target: 'order_line', cardinality: 'one', ...over } };
			return raws;
		};
		expect(messages(roles({}))).toEqual([expect.stringContaining("'serial.roles.picked': deleting an 'order'")]);
		expect(messages(roles({ on_delete: 'cascade' }))).toEqual([]);
	});

	it("a key under fields: says to declare it under relationships:, with the line", () => {
		const fields = (holder: string, target: string, nullable: boolean): RawYaml[] => {
			const raws = ORDERS();
			raws.find((r) => r.entity.name === holder)!.fields = {
				[`${target}_id_2`]: { type: 'uuid', foreign_key: `${target}s.id`, ...(nullable ? { nullable: true } : { required: true }) },
			};
			return raws;
		};
		const [required] = messages(fields('serial', 'order_line', false));
		expect(required).toContain("'serial.fields.order_line_id_2.foreign_key': deleting an 'order' deletes both rows, and this key can stop it.");
		expect(required).toContain("declare it under 'relationships:'");
		// The column's own name is taken by the column: the relationship is given the target's.
		expect(required).toContain("Write 'order_line: { type: belongs_to, target: order_line, foreign_key: order_line_id_2, on_delete: cascade }'");
		expect(required).not.toContain('set_null');
		expect(messages(fields('serial', 'order_line', true))[0]).toContain('on_delete: set_null, nullable: true }');
		expect(messages(fields('order_line', 'serial', false))).toEqual([]);
	});

	it("the relationship a key under fields: is told to write never has a column's name", () => {
		const advised = (fields: RawYaml): string | undefined => {
			const raws = ORDERS();
			raws.find((r) => r.entity.name === 'serial')!.fields = fields;
			return /Write '(\w+):/.exec(messages(raws)[0]!)?.[1];
		};
		const source = { type: 'uuid', foreign_key: 'order_lines.id', required: true };
		expect(advised({ source_id: source })).toBe('source');
		expect(advised({ source })).toBe('order_line');
		expect(advised({ source, order_line: { type: 'string' } })).toBe('order_line_ref');
		expect(advised({ order_line: source })).toBe('order_line_ref');
	});

	it("a key under fields: may name its table with the project's prefix", () => {
		const raws = ORDERS();
		raws.find((r) => r.entity.name === 'serial')!.fields = { picked_id: { type: 'uuid', foreign_key: 'app_order_lines.id' } };
		const entities = raws.map((raw, i) =>
			transformToEntity({ success: true, definition: EntityDefinitionSchema.parse(raw), filePath: `${i}.yaml` }, 'app_'),
		);
		expect(validateParts(entities, { tenancyColumn: 'tenant_id', definitions: definitionsOf(raws) }).map((i) => i.message)).toEqual([
			expect.stringContaining("'serial.fields.picked_id.foreign_key'"),
		]);
	});

	it("a key under fields: that a relationship holds is read as the relationship", () => {
		const raws = withRefs(ORDERS(), { serial: { other: refers('order_line', { on_delete: 'cascade' }) } });
		raws.find((r) => r.entity.name === 'serial')!.fields = { order_line_ref: { type: 'uuid', foreign_key: 'order_lines.id' } };
		expect(messages(raws)).toEqual([]);
	});
});

describe("P8: a part's reference to another row of its owner's kind", () => {
	/** project ─ task ─ dependency, comment ─ reply */
	const tasks = (): RawYaml[] => [
		entity('project'),
		part('task', 'project'),
		part('dependency', 'task'),
		part('comment', 'task'),
		part('reply', 'comment'),
	];
	const own = tasks().filter((r) => r.entity.name !== 'project').map((r) => (r.entity.name === 'task' ? entity('task') : r));
	const dependsOn = (over: RawYaml = {}) => ({ depends_on: refers('task', over) });

	it("is left alone: the owner's own delete doesn't count", () => {
		expect(messages(withRefs(structuredClone(own), { dependency: dependsOn() }))).toEqual([]);
		expect(messages(withRefs(structuredClone(own), { dependency: dependsOn({ on_delete: 'no_action' }) }))).toEqual([]);
	});

	it("is refused when a higher owner's delete takes both, and that owner is named", () => {
		expect(messages(withRefs(tasks(), { dependency: dependsOn() }))).toEqual([
			expect.stringContaining("'dependency.relationships.depends_on': deleting a 'project' deletes both rows"),
		]);
	});

	it('is refused from further down, whose own part_of names something else', () => {
		expect(messages(withRefs(structuredClone(own), { reply: { task: refers('task') } }))).toEqual([
			expect.stringContaining("'reply.relationships.task': deleting a 'task' deletes both rows"),
		]);
		expect(messages(withRefs(tasks(), { reply: { project: refers('project') } }))).toEqual([
			expect.stringContaining("'reply.relationships.project': deleting a 'project' deletes both rows"),
		]);
	});

	it('in a family the owner is the base and its kinds together', () => {
		const kinds = (): RawYaml[] => [
			entity('item', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['photo'], required: true } } }),
			entity('photo', { inherits: { base: 'item', as: 'photo' } }),
			part('tag', 'item'),
			part('photo_mark', 'photo'),
		];
		// A part of the base that names a kind, and a part of the kind that names the base.
		expect(messages(withRefs(kinds(), { tag: { other: refers('photo') } }))).toEqual([]);
		expect(messages(withRefs(kinds(), { tag: { other: refers('item') } }))).toEqual([]);
		expect(messages(withRefs(kinds(), { photo_mark: { other: refers('item') } }))).toEqual([]);
		expect(messages(withRefs(kinds(), { photo_mark: { other: refers('photo') } }))).toEqual([]);
	});
});

describe('P8: which owner is named, once', () => {
	// order (0) ─ order_line (1) ─ allocation (2), allocation_note (2 under allocation: 3)
	const nested = (): RawYaml[] => [
		entity('order'),
		part('order_line', 'order'),
		part('allocation', 'order_line'),
		part('allocation_note', 'allocation'),
	];

	it('the lowest owner whose delete the reference can stop', () => {
		const out = messages(withRefs(nested(), { allocation_note: { line: refers('order_line') } }));
		expect(out).toEqual([expect.stringContaining("deleting an 'order_line' deletes both rows")]);
	});

	it('an owner above, when no lower one holds both rows', () => {
		expect(one('shipment_line', 'order_line')).toEqual([expect.stringContaining("deleting an 'order' deletes")]);
		expect(one('serial', 'shipment')).toEqual([expect.stringContaining("deleting a 'shipment' deletes")]);
	});
});

describe('P8 and a family', () => {
	/**
	 * shelf ─ roll ─ photo (a kind of item, filed by its own key); scan is the other kind, part of the shelf.
	 * The shelf's delete takes the items' base rows in its own statement, after the shelf: shelf 0, item 0.5, roll 1,
	 * scan 1 (its own key is the shorter way), photo 1.5 (with the base row, not as deep as the roll puts it).
	 */
	const family = (): RawYaml[] => [
		entity('shelf'),
		part('roll', 'shelf'),
		entity('item', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['photo', 'scan'], required: true } } }),
		part('photo', 'roll', { inherits: { base: 'item', as: 'photo' } }),
		part('scan', 'shelf', { inherits: { base: 'item', as: 'scan' } }),
		part('tag', 'item'),
		part('shelf_note', 'shelf'),
		part('photo_mark', 'photo'),
		part('scan_mark', 'scan'),
		part('mark_note', 'photo_mark'),
	];
	const ref = (holder: string, target: string, over: RawYaml = {}) => messages(withRefs(family(), { [holder]: { other: refers(target, over) } }));

	it("a kind goes with its base's row, not as deep as its owner puts it", () => {
		expect(ref('photo', 'shelf_note')).toEqual([]);
		expect(ref('roll', 'photo')).toEqual([]);
		// A photo's owner is a roll: another roll may hold it. No owner above takes a photo a whole step below its roll.
		expect(ref('photo', 'roll')).toEqual([]);
		expect(ref('photo', 'shelf')).toEqual([expect.stringContaining("deleting a 'shelf'")]);
	});

	it("a base's row goes after the row deleted and before what hangs further down", () => {
		// The row's own cascades run first: a part of the owner that names a base row goes through (FD-11's cover).
		expect(ref('roll', 'item')).toEqual([]);
		expect(ref('shelf_note', 'item')).toEqual([]);
		// Two steps down, or under the base itself, it does not. The owner of a photo_mark is a photo, an item too, and the
		// owner of a tag is an item: an item's own delete doesn't count, the delete of a roll, which takes items, does.
		expect(ref('photo_mark', 'item')).toEqual([expect.stringContaining("'photo_mark.relationships.other': deleting a 'roll'")]);
		expect(ref('tag', 'item')).toEqual([expect.stringContaining("'tag.relationships.other': deleting a 'roll'")]);
		expect(ref('photo', 'item')).toEqual([expect.stringContaining("deleting a 'photo'")]);
		expect(ref('item', 'tag', { nullable: true })).toEqual([]);
	});

	it("a kind that owns parts is deleted by its base's row: its parts are two levels down", () => {
		expect(ref('photo_mark', 'tag')).toEqual([expect.stringContaining("deleting a 'photo'")]);
		expect(ref('tag', 'photo_mark')).toEqual([]);
		// Not the delete of a photo_mark, the note's owner, but the delete of the photo above it.
		expect(ref('mark_note', 'photo_mark')).toEqual([expect.stringContaining("deleting a 'photo' deletes")]);
	});

	it('one row is one kind: parts of two kinds meet only under an owner of both', () => {
		// photo_mark is 2 and scan 1 under the shelf, which holds one of each.
		expect(ref('mark_note', 'scan_mark')).toEqual([expect.stringContaining("deleting a 'shelf'")]);
		// With no owner above the base, one delete takes one item: a photo's note and a scan's mark never both.
		const kinds = withRefs(
			[
				entity('item', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['photo', 'scan'], required: true } } }),
				entity('photo', { inherits: { base: 'item', as: 'photo' } }),
				entity('scan', { inherits: { base: 'item', as: 'scan' } }),
				part('tag', 'item'),
				part('photo_mark', 'photo'),
				part('mark_note', 'photo_mark'),
				part('scan_mark', 'scan'),
			],
			{ mark_note: { other: refers('scan_mark') } },
		);
		expect(messages(kinds)).toEqual([]);
	});
});

describe('P8 and a family: the models that only deletes showed', () => {
	const item = (rest: RawYaml = {}): RawYaml =>
		entity('item', { ...rest, discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['album', 'photo', 'scan'], required: true } } });
	const kind = (name: string, rest: RawYaml = {}): RawYaml => entity(name, { inherits: { base: 'item', as: name }, ...rest });
	const kindPart = (name: string, owner: string): RawYaml => kind(name, { relationships: { [owner]: partOf(owner, `${name}s`) } });

	it("a base that is a part, with a kind that has an owner of its own: the other kind's row goes as deep as the base's owner puts it", () => {
		const shelf = (photo: RawYaml): RawYaml[] => [
			entity('shelf'),
			part('roll', 'shelf'),
			part('box', 'shelf'),
			item({ relationships: { box: partOf('box', 'items') } }),
			photo,
			kind('scan', { relationships: { source_roll: refers('roll') } }),
		];
		const refused = [expect.stringContaining("'scan.relationships.source_roll': deleting a 'shelf'")];
		expect(messages(shelf(kindPart('photo', 'roll')))).toEqual(refused);
		expect(messages(shelf(kind('photo')))).toEqual(refused);
		// The base's own reference too: a scan's base row goes by its box, though a photo's is named by the statement.
		const onBase = withRefs(shelf(kindPart('photo', 'roll')), { item: { held: refers('roll', { foreign_key: 'held_id' }) } });
		expect(messages(onBase)).toContainEqual(expect.stringContaining("'item.relationships.held': deleting a 'shelf'"));
	});

	it("a delete that takes other rows of the owner's kind counts: an album takes its photos", () => {
		const raws = [item(), kind('album'), kindPart('photo', 'album'), part('mark', 'photo', { relationships: { same_as: refers('photo') } })];
		expect(messages(raws)).toEqual([expect.stringContaining("'mark.relationships.same_as': deleting an 'album'")]);
	});

	it("a second key that can be empty, or name another owner, doesn't shorten the way down", () => {
		const raws = withRefs(ORDERS(), {
			shipment_line: { other: refers('order_line'), return_order: refers('order', { on_delete: 'cascade', nullable: true }) },
		});
		expect(messages(raws)).toEqual([expect.stringContaining("'shipment_line.relationships.other': deleting an 'order'")]);
	});

	it("a kind with no owner of its own has its base's", () => {
		const raws = (about: 'note' | 'entry'): RawYaml[] => {
			const all = [
				entity('task'),
				part('entry', 'task', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['note'], required: true } } }),
				entity('note', { inherits: { base: 'entry', as: 'note' } }),
			];
			return withRefs(all, { [about]: { about: refers('task') } });
		};
		expect(messages(raws('entry'))).toEqual([]);
		expect(messages(raws('note'))).toEqual([]);
	});

	it("under a kind's delete the row named is as soon as a written cascade takes it", () => {
		// Under `a`'s delete both are a step down. Under the delete of a photo, `target` also goes by its key to the photo.
		const raws = [
			item(),
			kind('photo'),
			part('tag', 'item'),
			part('a', 'tag'),
			part('holder', 'a', { relationships: { other: refers('target') } }),
			part('target', 'a', { relationships: { photo: refers('photo', { on_delete: 'cascade' }) } }),
		];
		expect(messages(raws)).toEqual([expect.stringContaining("'holder.relationships.other': deleting an 'item'")]);
	});
});

describe('P8 under a version: the version rule says it, once', () => {
	const form = (): RawYaml[] => [
		entity('form'),
		entity('form_version', { relationships: { form: { type: 'version_of', target: 'form', foreign_key: 'form_id', inverse: 'versions' } } }),
		part('section', 'form_version'),
		part('question', 'section'),
	];
	const raws = () => withRefs(form(), { question: { other: refers('form_version') } });

	it('P8 says nothing of a row under a version; validate-versions says it', () => {
		expect(messages(raws())).toEqual([]);
		const versions = validateVersions(parsed(raws()), { junctions: [], tenancyColumn: 'tenant_id' });
		expect(versions.map((i) => i.message)).toEqual([expect.stringContaining("'question': relationships.other: 'on_delete: restrict'")]);
	});

	it('a row beside the versions is P8 like any other', () => {
		const beside = withRefs([...form(), part('comment', 'form'), part('reply', 'comment')], { reply: { form: refers('form') } });
		expect(messages(beside)).toEqual([expect.stringContaining("'reply.relationships.form': deleting a 'form'")]);
		expect(validateVersions(parsed(beside), { junctions: [], tenancyColumn: 'tenant_id' })).toEqual([]);
	});
});

describe('P8: models a second round of deletes showed', () => {
	const family = (kinds: string[], rest: RawYaml = {}): RawYaml =>
		entity('item', { ...rest, discriminator: 'kind', fields: { kind: { type: 'enum', choices: kinds, required: true } } });
	const kind = (name: string, rest: RawYaml = {}): RawYaml => entity(name, { inherits: { base: 'item', as: name }, ...rest });
	const kindPart = (name: string, owner: string): RawYaml => kind(name, { relationships: { [owner]: partOf(owner, `${name}s`) } });
	const albums = (ref: RawYaml): RawYaml[] => [
		family(['album', 'photo']),
		kind('album'),
		kindPart('photo', 'album'),
		part('page', 'album', { relationships: { other: ref } }),
	];

	it("a part of an album names a photo of it: the photo goes by its own base row, a step and a half down", () => {
		expect(messages(albums(refers('photo')))).toEqual([]);
	});

	it('a kind that names its own kind, beside another kind with an owner of its own: it counts from the base\'s owner', () => {
		const raws = [
			entity('shelf'),
			part('box', 'shelf'),
			family(['photo', 'scan'], { relationships: { box: partOf('box', 'items') } }),
			kindPart('photo', 'shelf'),
			kind('scan', { relationships: { replaces: refers('scan', { nullable: true }) } }),
		];
		expect(messages(raws)).toEqual([]);
	});

	it("a part of an album names an album: a delete that takes photos takes no other album", () => {
		expect(messages(albums(refers('album')))).toEqual([]);
		// Albums under a shelf: its delete takes others, and is named.
		const shelved = [entity('shelf'), ...albums(refers('album'))];
		shelved[2] = kindPart('album', 'shelf');
		expect(messages(shelved)).toEqual([expect.stringContaining("'page.relationships.other': deleting a 'shelf'")]);
	});

	const soft = (raws: RawYaml[], name: string) => {
		raws.find((r) => r.entity.name === name)!.behaviors = ['soft_delete'];
		return raws;
	};
	const cascade = (target: string) => refers(target, { foreign_key: `${target}_id`, on_delete: 'cascade' });
	const stops = [expect.stringContaining("'shipment_line.relationships.other': deleting an 'order'")];
	const lines = { shipment_line: { other: refers('order_line') } };

	it('an owner with soft_delete that a cascade from above deletes counts, however far up', () => {
		const under = (above: RawYaml[], name: string) =>
			soft(withRefs([...above, ...ORDERS()], { ...lines, order: { [name]: cascade(name) } }), 'order');
		expect(messages(under([entity('account')], 'account'))).toEqual(stops);
		// Through a soft entity that is itself deleted so.
		const twice = [entity('account'), entity('client', { relationships: { account: cascade('account') } })];
		expect(messages(soft(under(twice, 'client'), 'client'))).toEqual(stops);
		// Through a soft part, whose owner is deleted.
		const parted = [entity('account'), part('client', 'account')];
		expect(messages(soft(under(parted, 'client'), 'client'))).toEqual(stops);
	});

	it('one that a cascade takes only from rows with soft_delete does not', () => {
		const raws = soft(soft(withRefs([entity('account'), ...ORDERS()], { ...lines, order: { account: cascade('account') } }), 'order'), 'account');
		expect(messages(raws)).toEqual([]);
		expect(messages(soft(withRefs(ORDERS(), { ...lines, order: { order: cascade('order') } }), 'order'))).toEqual([]);
	});

	it("a kind's soft_delete is its base's, and so is a cascade written on the base", () => {
		const raws = (base: RawYaml): RawYaml[] => [
			entity('account'),
			{ ...family(['album'], base), behaviors: ['soft_delete'] },
			kind('album'),
			part('line', 'album'),
			part('sheet', 'album'),
			part('sheet_line', 'sheet', { relationships: { other: refers('line') } }),
		];
		expect(messages(raws({}))).toEqual([]);
		expect(messages(raws({ relationships: { account: cascade('account') } }))).toEqual([
			expect.stringContaining("'sheet_line.relationships.other': deleting an 'album'"),
		]);
	});

	it('two keys under fields: to one table are told two names, and the YAML with both lines loads', () => {
		const raws = ORDERS();
		const key = { type: 'uuid', foreign_key: 'order_lines.id', required: true };
		raws.find((r) => r.entity.name === 'serial')!.fields = { first: key, second: key };
		const names = messages(raws).map((m) => /Write '(\w+):/.exec(m)?.[1]);
		expect(names).toEqual(['order_line', 'order_line_ref']);
		raws.find((r) => r.entity.name === 'serial')!.fields.third = key;
		expect(new Set(messages(raws).map((m) => /Write '(\w+):/.exec(m)?.[1])).size).toBe(3);
	});
});
