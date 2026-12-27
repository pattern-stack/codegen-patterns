/**
 * REF-1: which foreign keys get an index of their own, on facts alone. An index or a unique serves a key when its first
 * columns do (the reference, or the tenant and then the reference when the key carries the tenant) and its rows do (the
 * whole table, or every row that has the reference).
 */

import { describe, expect, it } from 'bun:test';
import { type LookupIndex, referencesToIndex, servesReference } from '../../../derived/constraints/declared';

const TENANT = 'tenant_id';
const on = (columns: (string | null)[], where: string | null = null): LookupIndex => ({ columns, where, method: 'btree' });
const plain = { column: 'order_id', keyColumns: ['order_id'] };
const carried = { column: 'order_id', keyColumns: ['order_id', TENANT] };
const serves = (index: LookupIndex, ref = plain, tenant: string | null = TENANT) => servesReference(index, ref, tenant);

describe('the first columns', () => {
	it('an index that starts with the reference serves it, however long it is', () => {
		expect(serves(on(['order_id']))).toBe(true);
		expect(serves(on(['order_id', 'position']))).toBe(true);
		expect(serves(on(['position', 'order_id']))).toBe(false);
	});

	it('(tenant, reference) serves a key that carries the tenant, and no other', () => {
		expect(serves(on([TENANT, 'order_id']), carried)).toBe(true);
		expect(serves(on([TENANT, 'order_id', 'position']), carried)).toBe(true);
		expect(serves(on([TENANT, 'order_id']), plain)).toBe(false);
	});

	it('the reference must come right behind the tenant', () => {
		expect(serves(on([TENANT, 'status', 'order_id']), carried)).toBe(false);
		expect(serves(on([TENANT]), carried)).toBe(false);
	});

	it('an index that starts with an expression serves nothing', () => {
		expect(serves(on([null, 'order_id']))).toBe(false);
	});
});

describe('the method', () => {
	it('an index that keeps no order serves nothing, whatever it starts with', () => {
		expect(serves({ ...on(['order_id', 'tags']), method: 'gin' })).toBe(false);
	});
});

describe('the rows', () => {
	it.each(['order_id IS NOT NULL', '"order_id" is not null', '( order_id   IS NOT NULL )', '(("Order_ID" IS NOT NULL))'])(
		'where %s is every row the look-up asks for',
		(where) => {
			expect(serves(on(['order_id'], where))).toBe(true);
		},
	);

	it.each(['paid_at IS NULL', 'position IS NOT NULL', 'order_id IS NOT NULL AND paid_at IS NULL', 'tenant_id IS NULL'])(
		'where %s leaves rows out, so it serves nothing',
		(where) => {
			expect(serves(on(['order_id'], where))).toBe(false);
		},
	);
});

describe('the references that get an index', () => {
	const ref = (over: { index?: boolean; keyColumns?: string[]; source?: string } = {}) => ({
		column: 'order_id',
		prop: 'orderId',
		keyColumns: ['order_id'],
		index: undefined as boolean | undefined,
		source: 'a key',
		...over,
	});
	const columns = (refs: ReturnType<typeof ref>[], indexes: LookupIndex[] = []) => referencesToIndex(refs, indexes, TENANT).map((r) => r.column);

	it('every reference nothing serves', () => {
		expect(columns([ref()])).toEqual(['order_id']);
		expect(columns([ref()], [on(['order_id', 'position'])])).toEqual([]);
	});

	it('index: true prints one whatever else serves, index: false none', () => {
		expect(columns([ref({ index: true })], [on(['order_id'])])).toEqual(['order_id']);
		expect(columns([ref({ index: false })])).toEqual([]);
	});

	it('two keys on one column get one index, when either of them is not served', () => {
		const both = [ref({ keyColumns: ['order_id', TENANT], source: 'carried' }), ref({ source: 'plain' })];
		expect(referencesToIndex(both, [on([TENANT, 'order_id'])], TENANT).map((r) => r.source)).toEqual(['plain']);
		expect(columns([ref(), ref()])).toEqual(['order_id']);
		expect(columns(both, [on(['order_id'])])).toEqual([]);
	});
});
