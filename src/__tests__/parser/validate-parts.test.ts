/**
 * PART-1 (ADR-048 §2) — `part_of`: the single-file refusals (the schema), the cross-file rules P1–P8
 * (`validateParts`), the relationship-kinds table, and the whole-set readers (`partsOf`, `keyPairsOf`).
 *
 * Every negative case is a clean owner + part with one line changed, asserting the message names the part, the owner
 * and the key.
 */

import { describe, expect, it } from 'bun:test';

import { validateParts } from '../../parser/validate-parts';
import { RELATIONSHIP_KINDS, RELATIONSHIP_TYPES, holdsKey, onDeleteOf, ownsTarget } from '../../schema/relationship-kinds';
import { keyPairsOf, partsOf } from '../../schema/parts';
import { parseRaw, schemaIssues, type RawYaml } from './inheritance-family';

const OPTS = { tenancyColumn: 'tenant_id' } as const;

function order(over: (raw: RawYaml) => void = () => {}): RawYaml {
	const raw: RawYaml = {
		entity: { name: 'order', plural: 'orders', context: 'sales' },
		tenant_scoped: true,
		fields: { tenant_id: { type: 'uuid', required: true }, title: { type: 'string', required: true } },
	};
	over(raw);
	return raw;
}

function line(over: (raw: RawYaml) => void = () => {}): RawYaml {
	const raw: RawYaml = {
		entity: { name: 'order_line', plural: 'order_lines', context: 'sales' },
		tenant_scoped: true,
		fields: { tenant_id: { type: 'uuid', required: true }, sku: { type: 'string', required: true } },
		relationships: {
			order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' },
		},
	};
	over(raw);
	return raw;
}

function errors(...raws: RawYaml[]): string {
	return validateParts(raws.map((r, i) => parseRaw(r, `e${i}.yaml`)), OPTS)
		.filter((i) => i.severity === 'error')
		.map((i) => i.message)
		.join('\n');
}

describe('the relationship-kinds table', () => {
	it('has a row for every type the schema accepts, and only those', () => {
		expect(Object.keys(RELATIONSHIP_KINDS).sort()).toEqual([...RELATIONSHIP_TYPES].sort());
	});

	it('says which types hold the key and which owns', () => {
		expect(RELATIONSHIP_TYPES.filter((t) => holdsKey({ type: t }))).toEqual(['belongs_to', 'part_of']);
		expect(RELATIONSHIP_TYPES.filter((t) => ownsTarget({ type: t }))).toEqual(['part_of']);
	});

	it("gives an absent on_delete its type's default: restrict, a part's cascade, none off the key", () => {
		expect(onDeleteOf({ type: 'belongs_to' })).toBe('restrict');
		expect(onDeleteOf({ type: 'belongs_to', on_delete: 'set_null' })).toBe('set_null');
		expect(onDeleteOf({ type: 'part_of' })).toBe('cascade');
		expect(onDeleteOf({ type: 'has_many' })).toBeNull();
	});

	it('refuses a type with no row, naming the rows', () => {
		expect(() => holdsKey({ type: 'owns' })).toThrow(/relationship type 'owns' has no row; the rows are: belongs_to, part_of/);
	});
});

describe('the schema: what a part_of may not write', () => {
	it('a clean part parses', () => {
		expect(schemaIssues(line())).toEqual([]);
	});

	it('refuses nullable: a part always has its owner', () => {
		expect(schemaIssues(line((r) => (r.relationships.order.nullable = true))).join('\n')).toContain(
			"a part always has its owner: a 'part_of' key is required",
		);
	});

	it('refuses on_delete: a part is always deleted with its owner', () => {
		expect(schemaIssues(line((r) => (r.relationships.order.on_delete = 'restrict'))).join('\n')).toContain(
			"a 'part_of' is always 'on_delete: cascade'",
		);
	});

	it('refuses through: part_of is a direct edge', () => {
		expect(schemaIssues(line((r) => (r.relationships.order.through = 'x.y'))).join('\n')).toContain(
			"'part_of' is a direct edge to the owner",
		);
	});

	it('requires inverse: the owner names its parts', () => {
		expect(schemaIssues(line((r) => delete r.relationships.order.inverse)).join('\n')).toContain(
			"a 'part_of' must name its 'inverse'",
		);
	});

	it('allows match: (a composite key onto the owner), as on belongs_to', () => {
		expect(
			schemaIssues(
				line((r) => {
					r.relationships.order.match = { sku: 'title' };
				}),
			),
		).toEqual([]);
	});
});

describe('validateParts (P1–P8)', () => {
	it('a clean owner and part validate clean', () => {
		expect(errors(order(), line())).toBe('');
	});

	it('P1 — two part_of on one entity', () => {
		expect(
			errors(
				order(),
				order((r) => {
					r.entity = { name: 'invoice', plural: 'invoices', context: 'sales' };
				}),
				line((r) => {
					r.relationships.invoice = { type: 'part_of', target: 'invoice', foreign_key: 'invoice_id', inverse: 'lines' };
				}),
			),
		).toContain("P1 — 'order_line' is 'part_of' 'order' (relationship 'order') and 'invoice'");
	});

	it('P2 — the owner is the part itself, or is missing', () => {
		expect(
			errors(
				line((r) => {
					r.relationships.order.target = 'order_line';
				}),
			),
		).toContain('P2 —');
		expect(errors(line())).toContain("there is no entity 'order' in the set");
	});

	it('P3 — a cycle through part_of', () => {
		const out = errors(
			order((r) => {
				r.relationships = { line: { type: 'part_of', target: 'order_line', foreign_key: 'line_id', inverse: 'orders' } };
			}),
			line(),
		);
		expect(out).toContain('P3 —');
		expect(out).toContain('order_line → order → order_line');
	});

	it("P4 — a part in another context than its owner's", () => {
		expect(
			errors(
				order(),
				line((r) => {
					r.entity.context = 'billing';
				}),
			),
		).toContain("P4 — 'order_line.relationships.order' (part_of 'order', key 'order_id'): a part lives in its owner's context. 'order' is in context 'sales', 'order_line' in context 'billing'");
	});

	it("P5 — a part whose tenancy is not its owner's", () => {
		expect(
			errors(
				order(),
				line((r) => {
					delete r.tenant_scoped;
					delete r.fields.tenant_id;
				}),
			),
		).toContain("P5 — 'order_line.relationships.order' (part_of 'order', key 'order_id'): a part shares its owner's tenant. 'order' is tenant_scoped on 'tenant_id', 'order_line' is not tenant_scoped");
	});

	it('P6 — the owner repeats the inverse edge with a has_many', () => {
		expect(
			errors(
				order((r) => {
					r.relationships = { order_lines: { type: 'has_many', target: 'order_line', foreign_key: 'order_id' } };
				}),
				line(),
			),
		).toContain("P6 — 'order.relationships.order_lines' (has_many 'order_line' over 'order_id') repeats");
	});

	it('P7 — the inverse names a relation the owner already has', () => {
		expect(
			errors(
				order((r) => {
					r.fields.customer_id = { type: 'uuid', required: true };
					r.relationships = { lines: { type: 'belongs_to', target: 'order', foreign_key: 'customer_id' } };
				}),
				line(),
			),
		).toContain("P7 — 'order_line.relationships.order' (part_of 'order', key 'order_id'): 'inverse: lines' names 'lines' on 'order', which is already relationship 'lines'");
	});

	it('P8 — a tenant-scoped part or owner whose tenant column would be nullable', () => {
		const out = errors(
			order((r) => {
				delete r.fields.tenant_id;
			}),
			line(),
		);
		expect(out).toContain("P8 — 'order' is tenant_scoped but does not declare its tenant column 'tenant_id'");
		expect(out).toContain("its key pins its tenant to its owner's, so both need it NOT NULL (P8)");
	});
});

describe('the whole-set readers', () => {
	it("partsOf: the parts that name an owner, from the parts' YAML", () => {
		expect(partsOf('order', [order(), line()] as never)).toEqual([
			{ name: 'order_line', relationship: 'order', foreignKey: 'order_id', inverse: 'lines' },
		]);
		expect(partsOf('order_line', [order(), line()] as never)).toEqual([]);
	});

	it("keyPairsOf: a tenant-scoped part's key carries its tenant; a belongs_to's does not", () => {
		expect(keyPairsOf({ type: 'part_of' }, 'tenant_id')).toEqual([['tenant_id', 'tenant_id']]);
		expect(keyPairsOf({ type: 'part_of' }, null)).toEqual([]);
		expect(keyPairsOf({ type: 'belongs_to' }, 'tenant_id')).toEqual([]);
		expect(keyPairsOf({ type: 'part_of', match: { kind: 'kind' } }, 'tenant_id')).toEqual([
			['kind', 'kind'],
			['tenant_id', 'tenant_id'],
		]);
		// A `match:` that already pins the tenant is not doubled.
		expect(keyPairsOf({ type: 'part_of', match: ['tenant_id'] }, 'tenant_id')).toEqual([['tenant_id', 'tenant_id']]);
	});
});
