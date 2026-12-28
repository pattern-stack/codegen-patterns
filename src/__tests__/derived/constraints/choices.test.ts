import { describe, expect, it } from 'bun:test';
import { deriveChoiceChecks, type ChoiceColumn } from '../../../derived/constraints/choices';
import { drizzlePostgresConstraints } from '../../../targets/drizzle/postgres/constraints';
import { drizzleSqliteConstraints } from '../../../targets/drizzle/sqlite/constraints';
import { sqliteStorageChecks } from '../../../targets/sqlite/checks';
import type { ColumnFact } from '../../../derived/tables/types';

const column = (over: Partial<ColumnFact>): ColumnFact => ({
	name: 'status',
	prop: 'status',
	path: ['status'],
	origin: 'field',
	kind: 'enum',
	isArray: false,
	nullable: false,
	default: null,
	choices: ['draft', 'sent'],
	maxLength: null,
	withTimezone: null,
	generatedId: false,
	...over,
});

const printed = (columns: readonly ChoiceColumn[]) =>
	deriveChoiceChecks('invoices', columns, 63).map((c) => drizzlePostgresConstraints.check(c.fact, 't'));

describe('deriveChoiceChecks', () => {
	it('holds an enum column to its choices, and an array to a subset of them', () => {
		expect(printed([column({})])).toEqual(["check('invoices_status_in', sql`${t.status} IN ('draft', 'sent')`)"]);
		expect(printed([column({ name: 'labels', prop: 'labels', isArray: true, choices: ['red', 'blue'] })])).toEqual([
			"check('invoices_labels_in', sql`${t.labels} <@ ARRAY['red', 'blue']::text[]`)",
		]);
	});

	it('writes a choice with an apostrophe as SQL does', () => {
		expect(printed([column({ choices: ["won't", 'sent'] })])).toEqual([
			"check('invoices_status_in', sql`${t.status} IN ('won''t', 'sent')`)",
		]);
	});

	it("has none for a child's inherited kind, a column of another type, or one with no choices", () => {
		expect(
			printed([column({ origin: 'inherited' }), column({ kind: 'string', choices: null }), column({ choices: [] })]),
		).toEqual([]);
	});

	it('shortens a name the database would cut, keeping two columns apart', () => {
		const long = 'a_column_name_that_is_long_enough_to_pass_the_limit_of_names';
		const names = deriveChoiceChecks('invoices', [column({ name: long }), column({ name: `${long}_too` })], 63).map((c) => c.fact.name);
		for (const name of names) expect(name).toMatch(/^invoices_[0-9a-f]{8}_in$/);
		expect(new Set(names).size).toBe(2);
		expect(deriveChoiceChecks('invoices', [column({ name: long })], null)[0]!.fact.name).toBe(`invoices_${long}_in`);
	});

	it('is the CHECK SQLite writes too, which has no array to hold', () => {
		const columns = [column({}), column({ name: 'labels', prop: 'labels', isArray: true })];
		expect(sqliteStorageChecks('invoices', columns)).toEqual([deriveChoiceChecks('invoices', columns, null)[0]!.fact]);
		// SQLite's table renderer adds its own, so the composer gets none from the constraint renderer.
		expect(drizzleSqliteConstraints.columnChecks('invoices', columns, null)).toEqual([]);
		expect(drizzlePostgresConstraints.columnChecks('invoices', columns, 63)).toHaveLength(2);
	});
});
