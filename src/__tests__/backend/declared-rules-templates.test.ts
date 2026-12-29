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
	});

	it("is accepted beside the index a part's key has unasked: the entry serves the key, so there is one index", () => {
		const l = locals('opportunity_line_item', { indexes: [{ fields: ['opportunity_id'], name: 'mine' }] });
		expect(l.tableConstraints.map((c) => c.name)).toEqual(['mine', 'opportunity_line_items_unit_price_range_check']);
	});
});

describe('a unique over an expression, and a global one', () => {
	const invoice = (unique_indexes: Raw[], over: Raw = {}) => locals('invoice', { unique_indexes, ...over });
	const lower = { fields: [{ expression: 'lower(number)' }], name: 'invoices_number_lower_uniq' };

	it('an expression is per tenant, with a second index for the rows with no tenant', () => {
		const l = invoice([lower], { tenant_scoped: { nullable: true } });
		expect(printed(l, 'invoices_number_lower_uniq')).toBe("uniqueIndex('invoices_number_lower_uniq').on(tCols.tenantId, sql`(lower(${tCols.number}))`).where(sql`${tCols.deletedAt} IS NULL`)");
		expect(printed(l, 'invoices_number_lower_uniq_no_tenant')).toBe(
			"uniqueIndex('invoices_number_lower_uniq_no_tenant').on(sql`(lower(${tCols.number}))`).where(sql`(${tCols.deletedAt} IS NULL) AND ${tCols.tenantId} IS NULL`)",
		);
		// With a tenant for every row (KEY-1's default) the first is the whole rule.
		expect(printed(invoice([lower]), 'invoices_number_lower_uniq_no_tenant')).toBeUndefined();
	});

	it('tenant: false is one index with no tenant column, named without it', () => {
		const l = invoice([{ fields: ['number'], tenant: false }]);
		expect(printed(l, 'invoices_number_uniq')).toBe("uniqueIndex('invoices_number_uniq').on(tCols.number).where(sql`${tCols.deletedAt} IS NULL`)");
		expect(l.tableConstraints.filter((c) => c.name.endsWith('_uniq'))).toHaveLength(1);
	});

	it.each<[Raw[], Raw, string]>([
		[
			[{ fields: ['tenant_id', 'number'], tenant: false }],
			{},
			"[codegen] 'invoice' unique_indexes[0]: with the tenant column 'tenant_id' the rule is per tenant again. Remove 'tenant_id' for a global rule, or 'tenant: false' for one per tenant.",
		],
		[
			[{ fields: ['number'], tenant: false }],
			{ tenant_scoped: false },
			"[codegen] 'invoice' unique_indexes[0]: 'invoice' is not tenant_scoped, so there is no tenant column to leave out: remove 'tenant: false'.",
		],
		[[{ ...lower, fields: [{ expression: 'lower(nmber_x)' }] }], {}, "[codegen] 'invoice' unique_indexes[0] fields[0] expression: 'nmber_x' at offset 6 is not a column of the table."],
		[[{ ...lower, fields: [{ expression: 'number' }] }], {}, "[codegen] 'invoice' unique_indexes[0] fields[0] expression: it is only a column. Write the column itself: number."],
		[[{ ...lower, fields: [lower.fields[0], lower.fields[0]] }], {}, `[codegen] 'invoice' unique_indexes[0]: (lower("number")) is listed twice.`],
		[[lower, { ...lower, name: 'again' }], {}, 'declare the same unique over (tenant_id, (lower("number"))). Declare it once.'],
	])('refuses %j', (entries, over, message) => {
		expect(() => invoice(entries, over)).toThrow(message);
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

	it('its uniques are per tenant too: two tenants may hold one value (ADR-042 §5(c))', () => {
		const l = locals('meeting', {
			fields: { title: { type: 'string', required: true, unique: true, index: true }, link: { type: 'string', nullable: true }, starts_at: { type: 'datetime', required: true } },
			unique_indexes: [{ fields: ['link'] }],
			queries: [],
		});
		expect(printed(l, 'meetings_tenant_id_title_uniq')).toBe("unique('meetings_tenant_id_title_uniq').on(tCols.tenantId, tCols.title).nullsNotDistinct()");
		// The child's tenant column is NOT NULL, so no second index for rows with no tenant.
		expect(printed(l, 'meetings_tenant_id_link_uniq')).toBe("uniqueIndex('meetings_tenant_id_link_uniq').on(tCols.tenantId, tCols.link)");
		expect(l.tableConstraints.filter((c) => c.name.includes('link'))).toHaveLength(1);
		// (tenant, title) can't serve a lookup on title alone, so the field's own index stays.
		expect(printed(l, 'meetings_title_idx')).toBe("index('meetings_title_idx').on(tCols.title)");
	});

	it("a rule over the base's column is refused, saying where it goes, in a unique's where: too", () => {
		const where = 'external_id IS NOT NULL';
		for (const over of [{ checks: [{ name: 'x', sql: where }] }, { unique_indexes: [{ fields: ['link'], name: 'x', where }] }]) {
			expect(() => locals('meeting', over)).toThrow("a rule over the base's goes on 'communication'.");
		}
	});
});

describe('a decimal is a number in the database (NUM-1)', () => {
	const fields = (over: Raw) => ({ name: { type: 'string', required: true }, ...over });
	const names = (l: Locals) => l.tableConstraints.map((c) => c.name).filter((n) => n.endsWith('_range_check'));

	it('every decimal has a check, with or without bounds; an integer only with one', () => {
		const l = locals('tenant', { fields: fields({ balance: { type: 'decimal' }, seats: { type: 'integer' }, limit_count: { type: 'integer', max: 9 } }) });
		expect(names(l)).toEqual(['tenants_balance_range_check', 'tenants_limit_count_range_check']);
		expect(printed(l, 'tenants_balance_range_check')).toBe(
			"check('tenants_balance_range_check', sql`${tCols.balance} not in ('NaN', 'Infinity', '-Infinity')`)",
		);
	});

	it('not one with choices: its column is text, held to them', () => {
		const l = locals('tenant', { fields: fields({ rate: { type: 'decimal', choices: ['1.0', '2.5'] } }) });
		expect(names(l)).toEqual([]);
	});

	it('a long name stops no app: the column in it is shortened, and only there', () => {
		const long = 'a_decimal_field_whose_name_goes_on_and_on_and_on';
		const l = locals('tenant', { fields: fields({ [long]: { type: 'decimal' }, balance: { type: 'decimal' } }) });
		expect(names(l)).toEqual([expect.stringMatching(/^tenants_[0-9a-f]{8}_range_check$/), 'tenants_balance_range_check']);
	});

	it("the API docs promise no check_violation for it: no request reaches the check", () => {
		const l = locals('tenant', { fields: fields({ balance: { type: 'decimal' } }) });
		const described = l.openApiOperations.flatMap((o) => o.items.filter((i) => i.status === 422).map((i) => i.description));
		expect(described.slice(0, 2)).toEqual(Array(2).fill('A foreign key names no existing row (code foreign_key_violation).'));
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
