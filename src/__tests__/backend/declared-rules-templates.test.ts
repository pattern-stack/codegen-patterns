/**
 * DDL-1 through the locals the entity template prints: `indexes:`, `checks:` and a field's range as entries of the table's
 * extra config, what a family child and a reference's key get, and the imports and API docs that follow from them.
 */

import { describe, expect, it } from 'bun:test';
import { baselineSet } from '../derived/_inputs';
import { backendLocalsFor } from '../derived/_render';

type Raw = Record<string, unknown>;
interface Locals {
	tableConstraints: { expr: string; name: string }[];
	drizzleOrmImports: string[];
	openApiOperations: { items: { status?: number; description?: string }[] }[];
	tableFacts: { constraints: { kind: string; fact: { name: string } }[] };
}

/** The baseline set with `over` merged into one entity. */
function locals(entity: string, over: Raw = {}): Locals {
	const set = structuredClone(baselineSet());
	Object.assign(set.entities.find((d) => d.entity.name === entity)!, over);
	return backendLocalsFor(set, entity) as unknown as Locals;
}
const printed = (l: Locals, name: string) => l.tableConstraints.find((c) => c.name === name)?.expr;
const customer = { customer: { type: 'belongs_to', target: 'account', foreign_key: 'customer_id' } };

describe("a reference's key, named without declaring it again under fields:", () => {
	it('an index and a one-to-one unique', () => {
		const l = locals('tenant', {
			relationships: customer,
			indexes: [{ fields: ['customer_id'] }],
			unique_indexes: [{ fields: ['customer_id'] }],
		});
		expect(printed(l, 'tenants_customer_id_idx')).toBe("index('tenants_customer_id_idx').on(tCols.customerId)");
		expect(printed(l, 'tenants_customer_id_uniq')).toBe("uniqueIndex('tenants_customer_id_uniq').on(tCols.customerId)");
	});

	it('is refused beside the index the key already has', () => {
		const over = { fields: { customer_id: { type: 'uuid', index: true } }, relationships: customer, indexes: [{ fields: ['customer_id'], name: 'mine' }] };
		expect(() => locals('tenant', over)).toThrow("[codegen] 'tenant': belongs_to 'customer_id' index and indexes[0] are the same index: declare it once.");
		// A part's key is indexed without being asked.
		expect(() => locals('opportunity_line_item', { indexes: [{ fields: ['opportunity_id'], name: 'mine' }] })).toThrow(/are the same index/);
	});
});

describe('the sql import follows the printed text', () => {
	it('is there for a table whose only SQL is a partial index, and not for one with none', () => {
		const partial = [{ fields: ['name'], where: 'name IS NOT NULL', name: 'tenants_named_idx' }];
		expect(locals('tenant', { indexes: partial }).drizzleOrmImports).toEqual(['sql']);
		expect(locals('tenant', { indexes: [{ fields: ['name'] }] }).drizzleOrmImports).toEqual([]);
		expect(locals('tenant', { indexes: [{ fields: [{ expression: 'lower(name)' }], name: 'tenants_lower_idx' }] }).drizzleOrmImports).toEqual(['sql']);
	});
});

describe('a family child has its own table', () => {
	it("its index gets its copy of the base's tenant column; its rules read its own columns", () => {
		const l = locals('meeting', {
			indexes: [{ fields: ['starts_at'] }],
			checks: [{ name: 'meetings_end_after_start', sql: 'ends_at IS NULL OR ends_at >= starts_at' }],
		});
		expect(printed(l, 'meetings_tenant_id_starts_at_idx')).toBe("index('meetings_tenant_id_starts_at_idx').on(tCols.tenantId, tCols.startsAt)");
		expect(printed(l, 'meetings_end_after_start')).toBe(
			"check('meetings_end_after_start', sql`${tCols.endsAt} IS NULL OR ${tCols.endsAt} >= ${tCols.startsAt}`)",
		);
	});

	it("a rule over the base's column is refused, saying where it goes, in a unique's where: too", () => {
		const where = 'external_id IS NOT NULL';
		for (const over of [{ checks: [{ name: 'x', sql: where }] }, { unique_indexes: [{ fields: ['link'], name: 'x', where }] }]) {
			expect(() => locals('meeting', over)).toThrow("a rule over the base's goes on 'communication'.");
		}
	});
});

describe('ranges and checks', () => {
	it('come last, ranges in field order, and are recorded as the table facts', () => {
		const l = locals('invoice');
		expect(l.tableConstraints.slice(-4).map((c) => c.name)).toEqual([
			'invoices_line_count_range_check',
			'invoices_discount_percent_range_check',
			'invoices_paid_has_a_date',
			'invoices_due_not_before_issued',
		]);
		expect(new Set(l.tableFacts.constraints.map((c) => c.fact.name).filter(Boolean))).toEqual(new Set(l.tableConstraints.map((c) => c.name)));
	});

	it("the API docs' 422 names a broken rule only on a table that has one", () => {
		const unprocessable = (entity: string) =>
			locals(entity).openApiOperations.flatMap((o) => o.items.filter((i) => i.status === 422).map((i) => i.description));
		const plain = 'A foreign key names no existing row (code foreign_key_violation).';
		const ruled = 'A foreign key names no existing row (code foreign_key_violation), or the values break a rule of the table (code check_violation).';
		// Create and update, then the delete: it may clear the key another table's rule needs, whatever this table has.
		const cleared = 'Clearing the references to this row would break a rule of another table (code check_violation).';
		expect(unprocessable('invoice')).toEqual([ruled, ruled, cleared]);
		expect(unprocessable('deal_state')).toEqual([ruled, ruled, cleared]);
		expect(unprocessable('tenant')).toEqual([plain, plain, cleared]);
		// A kind CHECK is the generator's own: no value a caller sends can break it.
		expect(unprocessable('meeting')).toEqual([plain, plain, cleared]);
	});

	it("a family child's 422 covers its base's rules: one write makes both rows", () => {
		const set = structuredClone(baselineSet());
		Object.assign(set.entities.find((d) => d.entity.name === 'communication')!, { checks: [{ name: 'c_source', sql: "source <> ''" }] });
		const l = backendLocalsFor(set, 'meeting') as unknown as Locals;
		expect(l.openApiOperations.flatMap((o) => o.items).filter((i) => i.description?.includes('a rule of the table'))).toHaveLength(2);
	});

	it("a unique's where: must name a column, like every raw SQL text", () => {
		expect(() => locals('tenant', { unique_indexes: [{ fields: ['name'], name: 'x', where: '1 = 1' }] })).toThrow(
			"[codegen] 'tenant' unique_indexes[0] where: names no column of 'tenants'.",
		);
	});
});
