/**
 * `indexes:` and `checks:` as facts (DDL-1, `src/derived/constraints/declared.ts`): the tenant prefix per method, the
 * default name, two spellings of one index as one fact, and every refusal that needs the table or the database.
 */

import { describe, expect, it } from 'bun:test';
import { type DeclaredIndex, deriveChecks, deriveIndexes, indexText, type RuledTable } from '../../../derived/constraints/declared';
import { TARGET_PAIRS } from '../../../targets/pairs';

const [postgres, sqlite] = TARGET_PAIRS;
const invoices: RuledTable = {
	entityName: 'invoice',
	tableName: 'invoices',
	columns: ['id', 'customer_id', 'number', 'labels', 'issued_at', 'paid_at', 'tenant_id'].map((name) => ({
		name,
		prop: name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
		choices: null,
	})),
	tenantColumn: 'tenant_id',
	baseName: null,
};
const unscoped: RuledTable = { ...invoices, tenantColumn: null };
const child: RuledTable = { ...invoices, baseName: 'document' };

const derive = (entry: DeclaredIndex, table = invoices, database: (typeof TARGET_PAIRS)[number] = postgres) => deriveIndexes([entry], table, database)[0]!.fact;
const summary = (entry: DeclaredIndex, table = invoices) => {
	const fact = derive(entry, table);
	return `${fact.name}: ${indexText(fact)}`;
};

describe('an index entry', () => {
	it('gets the tenant column in front on a tenant-scoped table, unless tenant: false', () => {
		expect(summary({ fields: ['customer_id', 'issued_at'] })).toBe('invoices_tenant_id_customer_id_issued_at_idx: btree (tenant_id, customer_id, issued_at)');
		expect(summary({ fields: ['customer_id', 'issued_at'], tenant: false })).toBe('invoices_customer_id_issued_at_idx: btree (customer_id, issued_at)');
		expect(summary({ fields: ['customer_id'] }, unscoped)).toBe('invoices_customer_id_idx: btree (customer_id)');
	});

	it('a gin index never carries the tenant column', () => {
		expect(summary({ fields: ['labels'], using: 'gin' })).toBe('invoices_labels_idx: gin (labels)');
	});

	it('with tenant: false the author may place the tenant column', () => {
		expect(summary({ fields: ['customer_id', 'tenant_id'], tenant: false })).toBe('invoices_customer_id_tenant_id_idx: btree (customer_id, tenant_id)');
	});

	it("takes the author's name, a predicate and an expression", () => {
		expect(summary({ fields: [{ expression: 'lower(number)' }], where: 'paid_at IS NULL', name: 'invoices_unpaid_idx' })).toBe(
			'invoices_unpaid_idx: btree (tenant_id, (lower("number"))) where "paid_at" IS NULL',
		);
		expect(derive({ fields: ['number'], where: 'paid_at IS NULL', name: 'x' }).where).toEqual([{ column: 'paid_at', prop: 'paidAt' }, { text: ' IS NULL' }]);
	});

	it('two spellings of one index are one fact', () => {
		const plain = derive({ fields: ['number'] });
		expect(derive({ fields: [{ field: 'number' }] })).toEqual(plain);
		expect(derive({ fields: [{ field: 'number', order: 'asc', nulls: 'last' }], using: 'btree' })).toEqual(plain);
		const newest = derive({ fields: [{ field: 'issued_at', order: 'desc' }] });
		expect(derive({ fields: [{ field: 'issued_at', order: 'desc', nulls: 'first' }] })).toEqual(newest);
		expect(derive({ fields: [{ field: 'issued_at', order: 'desc', nulls: 'last' }] })).not.toEqual(newest);
		expect(indexText(derive({ fields: [{ field: 'issued_at', order: 'desc', nulls: 'last' }] }))).not.toBe(indexText(newest));
	});

	it.each<[DeclaredIndex, RuledTable, string]>([
		[{ fields: ['labls'], using: 'gin' }, invoices, "[codegen] 'invoice' indexes[0] fields[0]: 'labls' is not a column of 'invoices'. Columns: id, customer_id, number, labels, issued_at, paid_at, tenant_id."],
		[
			{ fields: ['tenant_id', 'number'] },
			invoices,
			"[codegen] 'invoice' indexes[0]: 'tenant_id' is the tenant column, which is put in front automatically: remove it from fields, or write 'tenant: false' to place it yourself.",
		],
		[{ fields: ['number', { field: 'number', order: 'desc' }] }, invoices, "[codegen] 'invoice' indexes[0]: 'number' is listed twice."],
		[
			{ fields: ['number'], tenant: false },
			unscoped,
			"[codegen] 'invoice' indexes[0]: 'invoice' is not tenant_scoped, so there is no tenant column to leave out: remove 'tenant: false'.",
		],
		[
			{ fields: ['labels'], using: 'gin', tenant: false },
			invoices,
			"[codegen] 'invoice' indexes[0]: a gin index never carries the tenant column: remove 'tenant: false'.",
		],
		[
			{ fields: [{ expression: 'number' }], name: 'x' },
			invoices,
			"[codegen] 'invoice' indexes[0] fields[0] expression: it is only a column. Write the column itself: number.",
		],
		[
			{ fields: [{ expression: 'lower(customer_nme)' }], name: 'x' },
			invoices,
			"[codegen] 'invoice' indexes[0] fields[0] expression: 'customer_nme' at offset 6 is not a column of the table. Columns: id, customer_id, number, labels, issued_at, paid_at, tenant_id. If it is something else, put it in double quotes.",
		],
		[
			{ fields: ['number'], where: 'invoices.number IS NULL', name: 'x' },
			invoices,
			"[codegen] 'invoice' indexes[0] where: names no column of 'invoices'. Write one unquoted, without the table in front. Columns: id, customer_id, number, labels, issued_at, paid_at, tenant_id.",
		],
	])('refuses %j', (entry, table, message) => {
		expect(() => derive(entry, table)).toThrow(new Error(message));
	});

	it('SQLite refuses what it has no word for, by name', () => {
		const on = (entry: DeclaredIndex) => () => derive(entry, invoices, sqlite);
		expect(on({ fields: ['labels'], using: 'gin' })).toThrow("SQLite has no 'gin' index (it has btree): remove 'using: gin'.");
		expect(on({ fields: [{ field: 'number', nulls: 'first' }] })).toThrow("an index in SQLite can't say where NULLs go: remove 'nulls'.");
		expect(on({ fields: [{ field: 'number', opclass: 'text_pattern_ops' }] })).toThrow("SQLite has no operator classes: remove 'opclass'.");
		expect(on({ fields: [{ field: 'number', order: 'desc' }] })).not.toThrow();
	});
});

describe('a checks entry', () => {
	it('keeps its name and tokenizes its condition', () => {
		expect(deriveChecks([{ name: 'invoices_paid_after_issue', sql: 'paid_at IS NULL OR paid_at >= issued_at' }], invoices)).toEqual([
			{
				source: 'checks[0]',
				fact: {
					name: 'invoices_paid_after_issue',
					expression: [
						{ column: 'paid_at', prop: 'paidAt' },
						{ text: ' IS NULL OR ' },
						{ column: 'paid_at', prop: 'paidAt' },
						{ text: ' >= ' },
						{ column: 'issued_at', prop: 'issuedAt' },
					],
				},
			},
		]);
	});

	it('refuses a condition over no column of the table', () => {
		expect(() => deriveChecks([{ name: 'x', sql: '1 = 1' }], invoices)).toThrow("[codegen] 'invoice' checks[0] sql: names no column of 'invoices'.");
		expect(() => deriveChecks([{ name: 'x', sql: '"number" > 0' }], invoices)).toThrow('Write one unquoted');
	});

	it("tells a family child that a rule over the base's columns goes on the base", () => {
		const note = "This table holds only the child's own columns: a rule over the base's goes on 'document'.";
		expect(() => deriveChecks([{ name: 'x', sql: 'sent_at IS NULL' }], child)).toThrow(note);
		expect(() => derive({ fields: ['subject'] }, child)).toThrow(note);
	});
});
