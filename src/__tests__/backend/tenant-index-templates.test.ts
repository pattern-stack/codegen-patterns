/**
 * LIST-1 through the locals the templates print: the tenant's index, one case per kind of table, and that its columns are
 * the order a list with no `sort_by` asks for.
 */

import { describe, expect, it } from 'bun:test';
import type { DefinitionSet } from '../derived/_inputs';
import { backendLocalsFor, renderEntities } from '../derived/_render';

type Raw = Record<string, unknown>;
interface Constraint {
	name: string;
	builder: string;
	expr: string;
	comment: string | null;
}

const definition = (name: string, over: Raw = {}): Raw => ({
	entity: { name, plural: `${name}s` },
	fields: { code: { type: 'string', required: true } },
	...over,
});
const scoped = (name: string, over: Raw = {}) => definition(name, { tenant_scoped: true, ...over });
const timed = (name: string, over: Raw = {}) => scoped(name, { behaviors: ['timestamps'], ...over });

const setOf = (...entities: Raw[]) => ({ entities, junctions: [] }) as unknown as DefinitionSet;

/** The table of the first entity of the set. */
function table(subject: Raw, others: Raw[] = [], overrides: Raw = {}): Constraint[] {
	const name = (subject.entity as { name: string }).name;
	const locals = backendLocalsFor(setOf(subject, ...others), name, overrides) as unknown as { tableConstraints: Constraint[] };
	return locals.tableConstraints;
}
const tenantIndex = (constraints: Constraint[], name = 'lines_tenant_id_idx') => constraints.find((c) => c.name === name)?.expr;
const on = (columns: string, name = 'lines_tenant_id_idx') => `index('${name}').on(${columns})`;

const NARROW = on('tCols.tenantId');
const WIDE = on('tCols.tenantId, tCols.createdAt, tCols.id');
const SOFT = on('tCols.tenantId, tCols.createdAt, tCols.id, tCols.deletedAt');

describe("the tenant's index", () => {
	it('carries the order of a list, with timestamps', () => {
		const t = table(timed('line'));
		expect(tenantIndex(t)).toBe(WIDE);
		expect(t.find((c) => c.name === 'lines_tenant_id_idx')?.comment).toBe(
			'tenant_scoped behavior (ADR-042) — every scoped read filters on tenant_id, and a list with no sort_by is in this order',
		);
	});

	it('has deleted_at last with soft delete', () => {
		expect(tenantIndex(table(scoped('line', { behaviors: ['timestamps', 'soft_delete'] })))).toBe(SOFT);
		expect(tenantIndex(table(scoped('line', { behaviors: ['soft_delete', 'timestamps'] })))).toBe(SOFT);
	});

	it('is the tenant alone without timestamps, soft delete or not', () => {
		const t = table(scoped('line'));
		expect(tenantIndex(t)).toBe(NARROW);
		expect(t.find((c) => c.name === 'lines_tenant_id_idx')?.comment).toBe(
			'tenant_scoped behavior (ADR-042) — every scoped read filters on tenant_id',
		);
		expect(tenantIndex(table(scoped('line', { behaviors: ['soft_delete'] })))).toBe(NARROW);
	});

	it("is the tenant alone beside a created_at the author declared, which the list doesn't sort by", () => {
		const fields = { code: { type: 'string' }, created_at: { type: 'datetime', required: true } };
		expect(tenantIndex(table(scoped('line', { fields })))).toBe(NARROW);
	});

	it('takes a tenant column of another name', () => {
		const t = table(timed('line', { tenant_scoped: { column: 'workspace_id' } }));
		expect(tenantIndex(t, 'lines_workspace_id_idx')).toBe(on('tCols.workspaceId, tCols.createdAt, tCols.id', 'lines_workspace_id_idx'));
	});

	const family = {
		base: timed('line', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['letter'], required: true } } }),
		child: scoped('letter', { tenant_scoped: false, inherits: 'line', fields: { code: { type: 'string', required: true } } }),
	};

	it('is widened on a family base', () => {
		expect(tenantIndex(table(family.base, [family.child]))).toBe(WIDE);
	});

	it('is the tenant alone on a family child, whose created_at is on the base', () => {
		expect(tenantIndex(table(family.child, [family.base]), 'letters_tenant_id_idx')).toBe(on('tCols.tenantId', 'letters_tenant_id_idx'));
	});

	it('is as on any entity on a part, a version and an insert_only one', () => {
		const owner = timed('order');
		const part = timed('line', { relationships: { order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' } } });
		const version = timed('line', { relationships: { order: { type: 'version_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' } } });
		expect(tenantIndex(table(part, [owner]))).toBe(WIDE);
		expect(tenantIndex(table(version, [owner]))).toBe(WIDE);
		expect(tenantIndex(table(timed('line', { insert_only: true })))).toBe(WIDE);
	});

	it('is as on any entity on a custom-field value table', () => {
		const required = { type: 'uuid', required: true };
		const values = timed('line', {
			fields: { entity_type: { type: 'string', required: true }, entity_id: required, field_definition_id: required, user_id: required },
			eav_value_table: true,
			eav_definition_table: 'field_definition',
		});
		expect(tenantIndex(table(values, [definition('field_definition')]))).toBe(WIDE);
	});

	it('has no user_id key under user_tracking, and api: false changes nothing', () => {
		expect(tenantIndex(table(timed('line', { behaviors: ['timestamps', 'user_tracking'] })))).toBe(WIDE);
		expect(tenantIndex(table(timed('line', { api: false })))).toBe(WIDE);
	});

	it('is none on a table with no tenant', () => {
		expect(table(definition('line', { behaviors: ['timestamps'] })).filter((c) => c.builder === 'index')).toEqual([]);
	});

	it('is the tenant alone on SQLite, where codegen prints no list', () => {
		const t = table(timed('line', { behaviors: ['timestamps', 'soft_delete'] }), [], { target: { database: 'sqlite', orm: 'drizzle' } });
		expect(tenantIndex(t)).toBe(NARROW);
	});
});

describe('an index the author wrote', () => {
	const message =
		"[codegen] 'line': tenant_scoped and indexes[0] are the same index. " +
		"The tenant's own index is this one already: remove indexes[0].";

	it('is refused where it is the same index', () => {
		expect(() => table(timed('line', { indexes: [{ fields: ['created_at', 'id'] }] }))).toThrow(message);
		const soft = { behaviors: ['timestamps', 'soft_delete'], indexes: [{ fields: ['created_at', 'id', 'deleted_at'] }] };
		expect(() => table(scoped('line', soft))).toThrow(message);
	});

	it('is printed beside it where it is a beginning of it, or the same without deleted_at', () => {
		const names = (over: Raw) => table(timed('line', over)).map((c) => c.name);
		expect(names({ indexes: [{ fields: ['created_at'] }] })).toEqual(['lines_tenant_id_idx', 'lines_tenant_id_created_at_idx']);
		expect(names({ behaviors: ['timestamps', 'soft_delete'], indexes: [{ fields: ['created_at', 'id'] }] })).toEqual([
			'lines_tenant_id_idx',
			'lines_tenant_id_created_at_id_idx',
		]);
	});
});

describe("the index is the list's order", () => {
	it('has the columns of the default sort as its second and third key', () => {
		const set = setOf(timed('line'));
		const service = [...renderEntities(set, ['line'])].find(([path]) => path.endsWith('.service.ts'))?.[1] ?? '';
		const terms = [...service.matchAll(/sortTerms[^=]*=[^;]*;/g)].at(-1)?.[0] ?? '';
		const last = terms.slice(terms.lastIndexOf(':'.concat(' [')));
		const sorted = [...last.matchAll(/column: '(\w+)', direction: 'desc'/g)].map((m) => m[1]);
		expect(sorted).toEqual(['createdAt', 'id']);
		expect(tenantIndex(table(timed('line')))).toBe(on(['tenantId', ...sorted].map((c) => `tCols.${c}`).join(', ')));
	});
});
