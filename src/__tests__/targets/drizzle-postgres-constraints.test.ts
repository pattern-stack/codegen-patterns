/**
 * TGT-1: the drizzle/postgres constraint renderer writes today's text from constraint facts — the strings the
 * goldens pin, one case per shape — and the composers refuse to run without a renderer (never a silent default).
 */

import { describe, expect, it } from 'bun:test';
import { processFieldFeatures } from '../../../templates/entity/new/backend/entity-locals.js';
import type { ConstraintFact, IndexFact, IndexKey } from '../../derived/constraints/types';
import { constraintRendererFor, recordingConstraints } from '../../targets/constraints';
import { drizzlePostgresConstraints as pg } from '../../targets/drizzle/postgres/constraints';
import { TARGET_RENDERERS } from '../../targets/renderers';

describe('drizzle/postgres constraints', () => {
	it('is the pair\'s constraint renderer', () => {
		expect(TARGET_RENDERERS['drizzle/postgres'].constraints).toBe(pg);
		expect(constraintRendererFor({ database: 'postgres', orm: 'drizzle' }, 'test')).toBe(pg);
	});

	it('a column reference is an annotated .references callback (#631)', () => {
		expect(pg.columnReference({ column: 'account_id', targetExport: 'accounts', targetProp: 'id' })).toBe(
			'.references((): AnyPgColumn => accounts.id)',
		);
		// belongs_to and junction endpoints carry the referential action (ADR-021).
		expect(pg.columnReference({ column: 'account_id', targetExport: 'accounts', targetProp: 'id', onDelete: 'set null' })).toBe(
			".references((): AnyPgColumn => accounts.id, { onDelete: 'set null' })",
		);
	});

});

describe('drizzle/postgres uniques over an expression, and global ones (DDL-1)', () => {
	const lower = { expression: [{ text: 'lower(' }, { column: 'email', prop: 'email' }, { text: ')' }] };
	const tenant = { column: 'tenant_id', prop: 'tenantId' };
	const rule = { name: 'n', where: null, nullsNotDistinct: false, referenced: false, tenant: null } as const;

	it('an expression is SQL text in parentheses of its own', () => {
		expect(pg.unique({ ...rule, keys: [tenant, lower], tenant: 'each' }, 'tCols').expr).toBe(
			"uniqueIndex('n').on(tCols.tenantId, sql`(lower(${tCols.email}))`)",
		);
	});

	it('a global rule says what it gives away', () => {
		expect(pg.unique({ ...rule, keys: [{ column: 'slug', prop: 'slug' }], tenant: 'global' }, 'tCols')).toEqual({
			builder: 'uniqueIndex',
			expr: "uniqueIndex('n').on(tCols.slug)",
			comment: 'tenant: false — unique across every tenant: a value another tenant holds is refused, which tells the caller it exists (ADR-042)',
		});
	});

	it('a table constraint covers columns only: an expression in one is refused, never dropped', () => {
		for (const over of [{ referenced: true }, { nullsNotDistinct: true }]) {
			expect(() => pg.unique({ ...rule, ...over, keys: [lower] }, 'tCols')).toThrow("unique 'n': a UNIQUE constraint, or one where NULLs are equal, covers columns only.");
		}
	});
});

describe('drizzle/postgres indexes (DDL-1)', () => {
	const col = (column: string, over: Partial<IndexKey> = {}): IndexKey => ({
		on: { column, prop: column },
		order: 'asc',
		nulls: null,
		opclass: null,
		...over,
	});
	const lower: IndexKey['on'] = { expression: [{ text: 'lower(' }, { column: 'email', prop: 'email' }, { text: ')' }] };
	const text = (keys: IndexKey[], over: Partial<IndexFact> = {}) => pg.index({ name: 'i', method: 'btree', keys, where: null, ...over }, 'tCols');

	it('columns in the default order are bare', () => {
		expect(text([col('a')])).toBe("index('i').on(tCols.a)");
		expect(text([col('a'), col('b')])).toBe("index('i').on(tCols.a, tCols.b)");
	});

	it("a descending key says where NULLs go: Drizzle's bare .desc() is NULLS LAST, which Postgres's DESC is not", () => {
		expect(text([col('a', { order: 'desc' })])).toBe("index('i').on(tCols.a.desc().nullsFirst())");
		expect(text([col('a', { order: 'desc', nulls: 'last' })])).toBe("index('i').on(tCols.a.desc().nullsLast())");
		expect(text([col('a', { nulls: 'first' })])).toBe("index('i').on(tCols.a.asc().nullsFirst())");
	});

	it('an operator class', () => {
		expect(text([col('a', { opclass: 'text_pattern_ops' })])).toBe("index('i').on(tCols.a.op('text_pattern_ops'))");
		expect(text([col('a', { order: 'desc', opclass: 'text_pattern_ops' })])).toBe("index('i').on(tCols.a.desc().nullsFirst().op('text_pattern_ops'))");
	});

	it('an expression is SQL text in parentheses of its own, its order and class after it', () => {
		expect(text([col('t'), { ...col('x'), on: lower }])).toBe("index('i').on(tCols.t, sql`(lower(${tCols.email}))`)");
		expect(text([{ on: lower, order: 'desc', nulls: null, opclass: 'text_pattern_ops' }])).toBe(
			"index('i').on(sql`(lower(${tCols.email})) text_pattern_ops DESC NULLS FIRST`)",
		);
	});

	it('gin, and a partial index', () => {
		expect(text([col('tags')], { method: 'gin' })).toBe("index('i').using('gin', tCols.tags)");
		expect(text([col('a')], { where: [{ column: 'deleted_at', prop: 'deletedAt' }, { text: ' IS NULL' }] })).toBe(
			"index('i').on(tCols.a).where(sql`${tCols.deletedAt} IS NULL`)",
		);
	});
});

describe('drizzle/postgres ranges (DDL-1, NUM-1)', () => {
	const range = (type: 'integer' | 'decimal', min: number | null, max: number | null) =>
		pg.range({ name: 'r', column: 'pct', prop: 'pct', type, min, max }, 'tCols');
	const number = "${tCols.pct} not in ('NaN', 'Infinity', '-Infinity')";

	it('a decimal is a number, then within the bounds declared; zero is a bound', () => {
		expect(range('decimal', 0, 100)).toBe("check('r', sql`" + number + ' AND ${tCols.pct} >= 0 AND ${tCols.pct} <= 100`)');
		expect(range('decimal', -5, null)).toBe("check('r', sql`" + number + ' AND ${tCols.pct} >= -5`)');
		expect(range('decimal', null, null)).toBe("check('r', sql`" + number + '`)');
	});

	it("an integer's type holds nothing but numbers, so its check is its bounds", () => {
		expect(range('integer', 0, 100)).toBe("check('r', sql`${tCols.pct} >= 0 AND ${tCols.pct} <= 100`)");
		expect(range('integer', null, 0)).toBe("check('r', sql`${tCols.pct} <= 0`)");
	});
});

describe('recordingConstraints', () => {
	it('records every method that writes a constraint: a fact it leaves out would vanish from the SQLite DDL', () => {
		const recorded: ConstraintFact[] = [];
		const recording = recordingConstraints(pg, recorded);
		const methods = Object.entries(pg).filter(([key, value]) => typeof value === 'function' && key !== 'predicate' && key !== 'columnChecks');
		const facts: Record<string, unknown> = {
			columnReference: { column: 'a', targetExport: 'x', targetTable: 'x', targetColumn: 'id', targetProp: 'id' },
			index: { name: 'i', method: 'btree', keys: [{ on: { column: 'a', prop: 'a' }, order: 'asc', nulls: null, opclass: null }], where: null },
			unique: { name: 'u', keys: [{ column: 'a', prop: 'a' }], where: null, nullsNotDistinct: false, referenced: false, tenant: null },
			foreignKey: { name: 'f', props: ['a'], columns: ['a'], targetExport: 'x', targetTable: 'x', targetProps: ['id'], targetColumns: ['id'], onDelete: 'cascade', onUpdate: null },
			check: { name: 'c', expression: [{ column: 'a', prop: 'a' }] },
			range: { name: 'r', column: 'a', prop: 'a', type: 'integer', min: 0, max: null },
		};
		for (const [method, plain] of methods) {
			expect(facts[method], `this test has no fact for the renderer's '${method}'`).toBeDefined();
			const before = recorded.length;
			const printed = (recording as unknown as Record<string, (f: unknown, t: string) => unknown>)[method]!(facts[method], 'tCols');
			expect(printed).toEqual((plain as (f: unknown, t: string) => unknown)(facts[method], 'tCols'));
			expect(recorded.slice(before).map((r) => r.fact as unknown)).toEqual([facts[method]]);
		}
		expect(new Set(recorded.map((r) => r.kind)).size).toBe(methods.length);
	});
});

describe('drizzle/postgres uniques, foreign keys and checks', () => {
	const base = { name: 'n', keys: [{ column: 'tenant_id', prop: 'tenantId' }, { column: 'title', prop: 'title' }], where: null, nullsNotDistinct: false, referenced: false, tenant: null };

	it('plain → uniqueIndex', () => {
		expect(pg.unique(base, 't')).toEqual({ builder: 'uniqueIndex', expr: "uniqueIndex('n').on(t.tenantId, t.title)", comment: null });
	});

	it('NULLS NOT DISTINCT → the unique() table constraint (only it carries .nullsNotDistinct())', () => {
		expect(pg.unique({ ...base, nullsNotDistinct: true }, 't').expr).toBe("unique('n').on(t.tenantId, t.title).nullsNotDistinct()");
	});

	it('partial → uniqueIndex(…).where(sql`…`); a partial NULLS NOT DISTINCT is refused', () => {
		const r = pg.unique(
			{ ...base, where: [{ column: 'deleted_at', prop: 'deletedAt' }, { text: ' IS NULL' }] },
			't',
		);
		expect(r.expr).toBe("uniqueIndex('n').on(t.tenantId, t.title).where(sql`${t.deletedAt} IS NULL`)");
		expect(r.comment).toBeNull();
		expect(() => pg.unique({ ...base, nullsNotDistinct: true, where: [{ text: 'true' }] }, 't')).toThrow(/partial unique NULLS NOT DISTINCT/);
	});

	it('a referenced unique (a composite FK target) → unique(…) without NULLS NOT DISTINCT', () => {
		expect(pg.unique({ ...base, keys: [{ column: 'id', prop: 'id' }, { column: 'kind', prop: 'kind' }], referenced: true }, 't')).toEqual({
			builder: 'unique',
			expr: "unique('n').on(t.id, t.kind)",
			comment: null,
		});
	});

	it('a tenant-scoped rule says which rows it covers (IDENT-1)', () => {
		const where = [{ column: 'tenant_id', prop: 'tenantId' }, { text: ' IS NULL' }];
		expect(pg.unique({ ...base, tenant: 'each', nullsNotDistinct: true }, 't').comment).toBe(
			'tenant_scoped — unique per tenant; NULLS NOT DISTINCT, so the NULL tenant is one partition (ADR-042)',
		);
		// True of the paired index, of the `nulls_not_distinct: false` opt-out and of a NOT NULL tenant column.
		expect(pg.unique({ ...base, tenant: 'each' }, 't').comment).toBe(
			'tenant_scoped — unique per tenant; this index does not cover rows with no tenant',
		);
		expect(pg.unique({ ...base, keys: [{ column: 'title', prop: 'title' }], tenant: 'none', where }, 't')).toEqual({
			builder: 'uniqueIndex',
			expr: "uniqueIndex('n').on(t.title).where(sql`${t.tenantId} IS NULL`)",
			comment: 'tenant_scoped — the same rule for the rows with no tenant',
		});
	});

	it('a composite foreign key; one that carries a kind cascades a rename too', () => {
		const fact = { name: 'notes_base_kind_fk', props: ['id', 'kind'], targetExport: 'communications', targetProps: ['id', 'kind'], onDelete: 'cascade' } as const;
		const plain =
			"foreignKey({\n      name: 'notes_base_kind_fk',\n      columns: [tCols.id, tCols.kind],\n" +
			"      foreignColumns: [communications.id, communications.kind],\n    }).onDelete('cascade')";
		expect(pg.foreignKey({ ...fact, onUpdate: null }, 'tCols')).toBe(plain);
		expect(pg.foreignKey({ ...fact, onUpdate: 'cascade' }, 'tCols')).toBe(`${plain}.onUpdate('cascade')`);
	});

	it('a check', () => {
		expect(
			pg.check({ name: 'c', expression: [{ column: 'kind', prop: 'kind' }, { text: " = 'meeting'" }] }, 'tCols'),
		).toBe("check('c', sql`${tCols.kind} = 'meeting'`)");
	});
});

describe('the composers require the renderer', () => {
	it('processFieldFeatures without a constraint renderer throws', () => {
		expect(() =>
			processFieldFeatures([], {}, { entityName: 'deal', ownNaming: { plural: 'deals' }, entityTableName: 'deals' }, [], new Set()),
		).toThrow(/constraint renderer is required/);
	});
});
