/** The keys an entity's relationships hold (KEY-1): the one derivation the tables, the parents and the check all read. */
import { describe, expect, it } from 'bun:test';

import { deriveEntityKeys, familyKeys, keyName, neededColumnCheckName, uniqueTargetName, type KeyContext, type KeyDefinition } from '../../../derived/constraints/keys';

type Raw = Omit<KeyDefinition, 'entity'> & { fields?: Record<string, object> };
const entity = (name: string, raw: Raw = {}): KeyDefinition =>
	({ entity: { name, plural: `${name}s` }, ...raw }) as KeyDefinition;
const setOf = (...defs: KeyDefinition[]): KeyContext => {
	const byName = new Map(defs.map((d) => [d.entity.name, d]));
	return { definition: (name) => byName.get(name), tenancyColumn: 'tenant_id' };
};
const ref = (target: string, more: object = {}) => ({ type: 'belongs_to', target, foreign_key: `${target}_id`, ...more });
const scoped = { tenant_scoped: true } as const;
const keyOf = (def: KeyDefinition, name: string, ...others: KeyDefinition[]) =>
	deriveEntityKeys(def, setOf(def, ...others)).find((k) => k.relationship === name)!;

describe('the tenant is part of a key when both ends are tenant-scoped', () => {
	const order = entity('order', scoped);

	it('a reference, whichever column each end calls its tenant', () => {
		const note = entity('note', { ...scoped, relationships: { order: ref('order') } });
		expect(keyOf(note, 'order', order)).toEqual({
			relationship: 'order', target: 'order', column: 'order_id', usual: true, nullable: false, beside: [['tenant_id', 'tenant_id']], matched: false, onDelete: 'restrict', clears: null, needs: [],
		});
		const elsewhere = entity('order', { tenant_scoped: { column: 'workspace_id' } });
		expect(keyOf(note, 'order', elsewhere).beside).toEqual([['tenant_id', 'workspace_id']]);
	});

	it('a to-one role, and a part onto its owner', () => {
		const call = entity('call', { ...scoped, roles: { host: { target: 'order', cardinality: 'one' }, guests: { target: 'order', cardinality: 'many', via: 'x' } } });
		const keys = deriveEntityKeys(call, setOf(call, order));
		expect(keys.map((k) => [k.relationship, k.column, k.beside])).toEqual([['host', 'host_order_id', [['tenant_id', 'tenant_id']]]]);
		const line = entity('line', { ...scoped, relationships: { order: { ...ref('order'), type: 'part_of', inverse: 'lines' } } as never });
		expect(keyOf(line, 'order', order)).toMatchObject({ beside: [['tenant_id', 'tenant_id']], onDelete: 'cascade' });
	});

	it("a family child holds by its base's tenant, on either end", () => {
		const base = entity('asset', { ...scoped, discriminator: 'kind' });
		const vehicle = entity('vehicle', { inherits: 'asset', relationships: { order: ref('order') } });
		expect(keyOf(vehicle, 'order', base, order).beside).toEqual([['tenant_id', 'tenant_id']]);
		const trip = entity('trip', { ...scoped, relationships: { vehicle: ref('vehicle') } });
		expect(keyOf(trip, 'vehicle', base, vehicle).beside).toEqual([['tenant_id', 'tenant_id']]);
	});

	it('not when either end has none, nor when the relationship may cross, nor when the reference is the tenant', () => {
		const shared = entity('product');
		expect(keyOf(entity('note', { ...scoped, relationships: { product: ref('product') } }), 'product', shared).beside).toEqual([]);
		expect(keyOf(entity('product', { relationships: { order: ref('order', { cross_tenant: true }) } }), 'order', order).beside).toEqual([]);
		expect(keyOf(entity('note', { ...scoped, relationships: { order: ref('order', { cross_tenant: true }) } }), 'order', order).beside).toEqual([]);
		const own = entity('note', { ...scoped, relationships: { workspace: { type: 'belongs_to', target: 'workspace', foreign_key: 'tenant_id' } } as never });
		expect(keyOf(own, 'workspace', entity('workspace', scoped)).beside).toEqual([]);
	});
});

describe('the columns beside the reference', () => {
	const order = entity('order', { ...scoped, fields: { customer_id: { type: 'uuid', required: true } } });
	const note = (more: Raw) => entity('note', { ...scoped, ...more });

	it('the reference is first, then what `match:` names, then the tenant', () => {
		const def = note({ fields: { customer_id: { type: 'uuid', required: true } }, relationships: { order: ref('order', { match: ['customer_id'] }) } });
		expect(keyOf(def, 'order', order).beside).toEqual([['customer_id', 'customer_id'], ['tenant_id', 'tenant_id']]);
	});

	it('the user column that user_tracking adds is there and required, so a key on it needs no CHECK', () => {
		const tracked = { behaviors: ['user_tracking'] } as Raw;
		const def = note({ ...tracked, relationships: { order: ref('order', { match: ['user_id'], nullable: true }) } });
		expect(keyOf(def, 'order', entity('order', { ...scoped, ...tracked }))).toMatchObject({ beside: [['user_id', 'user_id'], ['tenant_id', 'tenant_id']], needs: [] });
	});

	it('the tenant named in `match:` onto a target that is not tenant-scoped (a membership holds its workspace)', () => {
		const membership = entity('membership', { fields: { workspace_id: { type: 'uuid', required: true } } });
		const def = note({ relationships: { author: { type: 'belongs_to', target: 'membership', foreign_key: 'author_id', match: { tenant_id: 'workspace_id' } } } as never });
		expect(keyOf(def, 'author', membership)).toMatchObject({ beside: [['tenant_id', 'workspace_id']], needs: [] });
	});

	it('set_null empties the reference alone; over a single column the plain action is already that', () => {
		const optional = { nullable: true, on_delete: 'set_null' };
		expect(keyOf(note({ relationships: { order: ref('order', optional) } }), 'order', order)).toMatchObject({ onDelete: 'set null', clears: ['order_id'] });
		expect(keyOf(note({ relationships: { order: ref('order', { ...optional, cross_tenant: true }) } }), 'order', order).clears).toBeNull();
	});

	describe('a set reference needs each column that can be NULL, because Postgres skips a key with a NULL in it', () => {
		const matched = (customer: object, more: Raw = {}) =>
			keyOf(note({ fields: { customer_id: customer }, relationships: { order: ref('order', { nullable: true, match: ['customer_id'] }) }, ...more }), 'order', order).needs;

		it('a declared column', () => {
			expect(matched({ type: 'uuid', nullable: true })).toEqual(['customer_id']);
			expect(matched({ type: 'uuid', required: true })).toEqual([]);
		});
		it('another relationship\'s key', () => {
			const of = (customer: object) =>
				keyOf(note({ relationships: { customer: ref('customer', customer), order: ref('order', { nullable: true, match: ['customer_id'] }) } }), 'order', order, entity('customer', scoped)).needs;
			expect(of({ nullable: true })).toEqual(['customer_id']);
			expect(of({})).toEqual([]);
		});
		it('the tenant, when some rows belong to none', () => {
			expect(matched({ type: 'uuid', required: true }, { tenant_scoped: { nullable: true } })).toEqual(['tenant_id']);
		});
		it('a column nothing declares is derived: nullable only while every reference that derives it is', () => {
			const kind = entity('doc', { fields: { kind: { type: 'enum', required: true } } });
			const both = (second: object) =>
				deriveEntityKeys(
					entity('memo', { relationships: { a: { ...ref('doc', { nullable: true, match: { doc_kind: 'kind' } }) }, b: { ...ref('doc', { match: { doc_kind: 'kind' }, ...second }), foreign_key: 'b_id' } } as never }),
					setOf(kind),
				).map((k) => k.needs);
			expect(both({ nullable: true })).toEqual([['doc_kind'], ['doc_kind']]);
			expect(both({})).toEqual([[], []]);
		});
		it('a required reference needs nothing: the column could never be NULL (the validator refuses the pair)', () => {
			expect(keyOf(note({ fields: { customer_id: { type: 'uuid', nullable: true } }, relationships: { order: ref('order', { match: ['customer_id'] }) } }), 'order', order).needs).toEqual([]);
		});
	});
});

describe('a family child holds its kind and its tenant to its base row', () => {
	it('both keys, on the shared id', () => {
		const base = entity('asset', { ...scoped, discriminator: 'kind' });
		const child = entity('vehicle', { inherits: 'asset' });
		expect(familyKeys(child, 'vehicles', setOf(base, child))).toEqual([
			{ holds: 'kind', name: 'vehicles_asset_kind_fk', columns: ['id', 'kind'], targetColumns: ['id', 'kind'] },
			{ holds: 'tenant', name: 'vehicles_asset_tenant_fk', columns: ['id', 'tenant_id'], targetColumns: ['id', 'tenant_id'] },
		]);
		expect(familyKeys(base, 'assets', setOf(base))).toEqual([]);
	});
});

describe('names', () => {
	describe('a key', () => {
		const order = entity('order', { ...scoped, fields: { customer_id: { type: 'uuid', required: true } } });
		const named = (rel: object, table = 'notes', maxBytes: number | null = 63) =>
			keyName(table, keyOf(entity('note', { ...scoped, relationships: { order: ref('order', rel) } }), 'order', order), maxBytes);
		const matched = { match: ['customer_id'] };

		it('is called after its table and its relationship when only the tenant is beside the reference', () => {
			expect(named({})).toBe('notes_order_fk');
		});

		it('says every column a match: puts beside it, the tenant too, so a key whose columns change is a new key', () => {
			expect(named(matched)).toBe('notes_order_customer_id_tenant_id_fk');
			// One that may leave its tenant has a column fewer, and another name.
			expect(named({ ...matched, cross_tenant: true })).toBe('notes_order_customer_id_fk');
			// The target's column is in it where it is called something else.
			expect(named({ match: { buyer_id: 'customer_id' } })).toBe('notes_order_buyer_id_customer_id_tenant_id_fk');
		});

		it("says the reference's own column where it isn't the usual one, so a reference that moves is a new key too", () => {
			expect(named({ foreign_key: 'placed_order_id' })).toBe('notes_order_placed_order_id_fk');
			expect(named({ ...matched, foreign_key: 'placed_order_id' })).toBe('notes_order_placed_order_id_customer_id_tenant_id_fk');
			// A role's default column has the target in it, so it changes with the target, and the name must too.
			const host = (more: object) => {
				const call = entity('call', { ...scoped, roles: { host: { target: 'order', cardinality: 'one', ...more } } } as never);
				return keyName('calls', keyOf(call, 'host', order), 63);
			};
			expect(host({})).toBe('calls_host_host_order_id_fk');
			expect(host({ column: 'host_id' })).toBe('calls_host_fk');
		});

		it('has eight hex characters for its columns when they do not fit, one name for one set', () => {
			// `<table>` + `_order_customer_id_tenant_id_fk` (31) is 63 bytes over a table of 32.
			expect(named(matched, 't'.repeat(32))).toHaveLength(63);
			const short = named(matched, 't'.repeat(33));
			expect(short).toMatch(/^t{33}_order_[0-9a-f]{8}_fk$/);
			expect(named({ ...matched, match: { buyer_id: 'customer_id' } }, 't'.repeat(33))).not.toBe(short);
			expect(named(matched, 't'.repeat(33), null)).toBe(`${'t'.repeat(33)}_order_customer_id_tenant_id_fk`);
			// Two sets that read the same when they are joined are two names all the same.
			const zones = entity('order', { ...scoped, fields: { region: { type: 'string', required: true }, zone: { type: 'string', required: true } } });
			const short33 = (match: unknown) =>
				keyName('t'.repeat(45), keyOf(entity('note', { ...scoped, relationships: { order: ref('order', { match }) } }), 'order', zones), 63);
			expect(short33({ region: 'zone' })).toMatch(/_order_[0-9a-f]{8}_fk$/);
			expect(short33({ region: 'zone' })).not.toBe(short33(['region', 'zone']));
		});
	});

	it("a set reference's CHECK is called after the reference and the column, which is eight hex characters when it doesn't fit", () => {
		expect(neededColumnCheckName('notes', 'order_id', 'customer_id', 63)).toBe('notes_order_id_needs_customer_id_match_check');
		// `<table>` + `_order_id_needs_customer_id_match_check` (39) is 63 bytes over a table of 24.
		expect(neededColumnCheckName('t'.repeat(24), 'order_id', 'customer_id', 63)).toHaveLength(63);
		expect(neededColumnCheckName('t'.repeat(25), 'order_id', 'customer_id', 63)).toMatch(/^t{25}_order_id_needs_[0-9a-f]{8}_match_check$/);
		expect(neededColumnCheckName('t'.repeat(25), 'order_id', 'customer_id', null)).toContain('_needs_customer_id_');
	});

	it("a parent's unique keeps its full name up to the database's limit, and only then is shortened", () => {
		// 63 bytes exactly: `<table>_id_` (4) + `tenant_id` (9) + `_uniq` (5) leaves 45 for the table.
		const at63 = 't'.repeat(45);
		expect(uniqueTargetName(at63, ['tenant_id'], 63)).toBe(`${at63}_id_tenant_id_uniq`);
		expect(uniqueTargetName(at63, ['tenant_id'], 63)).toHaveLength(63);
		const short = uniqueTargetName(`${at63}t`, ['tenant_id'], 63);
		expect(short).toMatch(/^t{46}_id_[0-9a-f]{8}_uniq$/);
		expect(short).toHaveLength(63);
		// The columns decide the short form, so two sets on one table stay two names, and a database without a limit has none.
		expect(uniqueTargetName(`${at63}t`, ['other_id'], 63)).not.toBe(short);
		expect(uniqueTargetName(`${at63}t`, ['tenant_id'], null)).toBe(`${at63}t_id_tenant_id_uniq`);
	});
});
