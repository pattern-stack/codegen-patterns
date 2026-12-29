/**
 * TGT-2a: the drizzle/sqlite constraint renderer's exact text per constraint shape, and the storage CHECKs SQLite
 * needs where Postgres enforces through a type (enum, max_length).
 */

import { describe, expect, it } from 'bun:test';
import { deriveFieldFacts } from '../../derived/columns/fields';
import { fieldColumn } from '../../derived/tables/columns';
import { drizzleSqliteConstraints as sqlite } from '../../targets/drizzle/sqlite/constraints';
import { drizzlePostgresConstraints as postgres } from '../../targets/drizzle/postgres/constraints';
import { sqliteStorageChecks } from '../../targets/sqlite/checks';

const base = { name: 'n', keys: [{ column: 'a', prop: 'a' }, { column: 'b', prop: 'b' }], where: null, nullsNotDistinct: false, referenced: false, tenant: null };

describe('drizzle/sqlite constraints', () => {
	it('a column reference is annotated AnySQLiteColumn, with the referential action', () => {
		expect(sqlite.columnReference({ column: 'account_id', targetExport: 'accounts', targetProp: 'id', onDelete: 'cascade' })).toBe(
			".references((): AnySQLiteColumn => accounts.id, { onDelete: 'cascade' })",
		);
		expect(sqlite.columnReference({ column: 'account_id', targetExport: 'accounts', targetProp: 'id' })).toBe(
			'.references((): AnySQLiteColumn => accounts.id)',
		);
	});

	it('uniques: plain, partial, referenced; NULLS NOT DISTINCT as an ifnull(…, X\'00\') expression index', () => {
		expect(sqlite.unique(base, 'tCols')).toEqual({ builder: 'uniqueIndex', expr: "uniqueIndex('n').on(tCols.a, tCols.b)", comment: null });
		expect(sqlite.unique({ ...base, where: [{ column: 'deleted_at', prop: 'deletedAt' }, { text: ' IS NULL' }] }, 'tCols').expr).toBe(
			"uniqueIndex('n').on(tCols.a, tCols.b).where(sql`${tCols.deletedAt} IS NULL`)",
		);
		expect(sqlite.unique({ ...base, referenced: true }, 'tCols')).toEqual({ builder: 'unique', expr: "unique('n').on(tCols.a, tCols.b)", comment: null });
		expect(sqlite.unique({ ...base, nullsNotDistinct: true, tenant: 'each' }, 'tCols').expr).toBe(
			"uniqueIndex('n').on(sql`ifnull(${tCols.a}, X'00')`, sql`ifnull(${tCols.b}, X'00')`)",
		);
		expect(() => sqlite.unique({ ...base, nullsNotDistinct: true, where: [{ text: 'true' }] }, 'tCols')).toThrow(/partial/);
	});

	it('a tenant-scoped rule over a column that can be empty is two plain indexes, and says which rows each covers (IDENT-1)', () => {
		const where = [{ column: 'tenant_id', prop: 'tenantId' }, { text: ' IS NULL' }];
		expect(sqlite.unique({ ...base, tenant: 'each' }, 'tCols')).toEqual({
			builder: 'uniqueIndex',
			expr: "uniqueIndex('n').on(tCols.a, tCols.b)",
			comment: 'tenant_scoped — unique per tenant; this index does not cover rows with no tenant',
		});
		expect(sqlite.unique({ ...base, tenant: 'none', where }, 'tCols')).toEqual({
			builder: 'uniqueIndex',
			expr: "uniqueIndex('n').on(tCols.a, tCols.b).where(sql`${tCols.tenantId} IS NULL`)",
			comment: 'tenant_scoped — the same rule for the rows with no tenant',
		});
	});

	it('an index key: a column, SQL text when it is descending (sqlite-core columns have no .desc()), an expression', () => {
		const lower = [{ text: 'lower(' }, { column: 'email', prop: 'email' }, { text: ')' }];
		const key = { order: 'asc', nulls: null, opclass: null } as const;
		expect(sqlite.index({ name: 'i', method: 'btree', keys: [{ ...key, on: { column: 'a', prop: 'a' } }], where: null }, 'tCols')).toBe("index('i').on(tCols.a)");
		expect(
			sqlite.index(
				{
					name: 'i',
					method: 'btree',
					keys: [
						{ ...key, on: { column: 'issued_at', prop: 'issuedAt' }, order: 'desc' },
						{ ...key, on: { expression: lower } },
						{ ...key, on: { expression: lower }, order: 'desc' },
					],
					where: [{ column: 'deleted_at', prop: 'deletedAt' }, { text: ' IS NULL' }],
				},
				'tCols',
			),
		).toBe(
			"index('i').on(sql`${tCols.issuedAt} DESC`, sql`(lower(${tCols.email}))`, sql`(lower(${tCols.email})) DESC`).where(sql`${tCols.deletedAt} IS NULL`)",
		);
	});

	it('a decimal range compares a number, not the TEXT it is stored as; an integer needs no cast', () => {
		const range = { name: 'r', column: 'pct', prop: 'pct', min: 0, max: 100 };
		const number = "${tCols.pct} NOT GLOB '*[^0-9.eE+-]*' AND ${tCols.pct} GLOB '*[0-9]*'";
		expect(sqlite.range({ ...range, type: 'decimal' }, 'tCols')).toBe(
			"check('r', sql`" + number + ' AND CAST(${tCols.pct} AS REAL) >= 0 AND CAST(${tCols.pct} AS REAL) <= 100`)',
		);
		expect(sqlite.range({ ...range, type: 'integer' }, 'tCols')).toBe("check('r', sql`${tCols.pct} >= 0 AND ${tCols.pct} <= 100`)");
	});

	it('foreign key and check share Drizzle’s spelling with Postgres', () => {
		expect(
			sqlite.foreignKey({ name: 'f', props: ['id', 'kind'], targetExport: 'bases', targetProps: ['id', 'kind'], onDelete: 'cascade', onUpdate: null }, 'tCols'),
		).toBe("foreignKey({\n      name: 'f',\n      columns: [tCols.id, tCols.kind],\n      foreignColumns: [bases.id, bases.kind],\n    }).onDelete('cascade')");
		const cascading = { name: 'f', props: ['id', 'kind'], targetExport: 'bases', targetProps: ['id', 'kind'], onDelete: 'cascade', onUpdate: 'cascade' } as const;
		// One renderer's text for both databases' Drizzle modules.
		for (const pair of [sqlite, postgres]) expect(pair.foreignKey(cascading, 'tCols')).toEndWith(".onDelete('cascade').onUpdate('cascade')");
		expect(sqlite.check({ name: 'c', expression: [{ column: 'kind', prop: 'kind' }, { text: " = 'meeting'" }] }, 'tCols')).toBe(
			"check('c', sql`${tCols.kind} = 'meeting'`)",
		);
	});
});

describe('sqliteStorageChecks', () => {
	const cols = deriveFieldFacts(
		{
			status: { type: 'enum', choices: ['open', "won't"] },
			title: { type: 'string', max_length: 80 },
			body: { type: 'string' },
			tags: { type: 'string_array' },
		},
		'note',
		null,
	).map((f) => fieldColumn(f));

	it('an enum gets IN (…) (SQL-quoted), a max_length string gets length(…) <= n; nothing else', () => {
		const checks = sqliteStorageChecks('notes', cols);
		expect(checks.map((c) => c.name)).toEqual(['notes_status_in', 'notes_title_len']);
		expect(sqlite.check(checks[0]!, 'tCols')).toBe("check('notes_status_in', sql`${tCols.status} IN ('open', 'won''t')`)");
		expect(sqlite.check(checks[1]!, 'tCols')).toBe("check('notes_title_len', sql`length(${tCols.title}) <= 80`)");
	});

	it('a child’s inherited kind has none (its RFC-0006 kind CHECK already fixes it)', () => {
		const kind = { ...cols[0]!, name: 'kind', prop: 'kind', origin: 'inherited' as const, choices: ['meeting'] };
		expect(sqliteStorageChecks('notes', [kind])).toEqual([]);
	});
});
