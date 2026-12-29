/**
 * PART-1 (ADR-048 §2) — `part_of`: the single-file refusals (the schema), the cross-file rules P1–P7
 * (`validateParts`), the relationship-kinds table, and the whole-set readers (`partsOf`, `keyPairsOf`).
 *
 * Every negative case is a clean owner + part with one line changed, asserting the message names the part, the owner
 * and the key.
 */

import { describe, expect, it } from 'bun:test';

import { validateParts } from '../../parser/validate-parts';
import { RELATIONSHIP_KINDS, RELATIONSHIP_TYPES, holdsKey, onDeleteOf, ownsTarget } from '../../schema/relationship-kinds';
import { keyPairsOf, partsOf } from '../../schema/parts';
import { definitionsOf, parseRaw, schemaIssues, type RawYaml } from './inheritance-family';

const OPTS = { tenancyColumn: 'tenant_id', tenantEntity: null } as const;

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

/** A tenant-scoped family base, `doc`, with one kind. Its child `memo` declares no tenancy (R5): it is its base's. */
function doc(over: (raw: RawYaml) => void = () => {}): RawYaml {
	const raw: RawYaml = {
		entity: { name: 'doc', plural: 'docs' },
		tenant_scoped: true,
		discriminator: 'kind',
		fields: {
			tenant_id: { type: 'uuid', required: true },
			kind: { type: 'enum', choices: ['memo'], required: true },
		},
	};
	over(raw);
	return raw;
}

function memo(): RawYaml {
	return {
		entity: { name: 'memo', plural: 'memos' },
		inherits: { base: 'doc', as: 'memo' },
		fields: { body: { type: 'string', required: true } },
	};
}

function errors(...raws: RawYaml[]): string {
	return validateParts(raws.map((r, i) => parseRaw(r, `e${i}.yaml`)), { ...OPTS, definitions: definitionsOf(raws) })
		.filter((i) => i.severity === 'error')
		.map((i) => i.message)
		.join('\n');
}

describe('the relationship-kinds table', () => {
	it('has a row for every type the schema accepts, and only those', () => {
		expect(Object.keys(RELATIONSHIP_KINDS).sort()).toEqual([...RELATIONSHIP_TYPES].sort());
	});

	it('says which types hold the key and which owns', () => {
		expect(RELATIONSHIP_TYPES.filter((t) => holdsKey({ type: t }))).toEqual(['belongs_to', 'part_of', 'version_of']);
		expect(RELATIONSHIP_TYPES.filter((t) => ownsTarget({ type: t }))).toEqual(['part_of', 'version_of']);
	});

	it("gives an absent on_delete its type's default: restrict, a part's cascade, none off the key", () => {
		expect(onDeleteOf({ type: 'belongs_to' })).toBe('restrict');
		expect(onDeleteOf({ type: 'belongs_to', on_delete: 'set_null' })).toBe('set_null');
		expect(onDeleteOf({ type: 'part_of' })).toBe('cascade');
		expect(onDeleteOf({ type: 'has_many' })).toBeNull();
	});

	it('a declaration with no type holds no key and owns nothing', () => {
		expect(holdsKey({})).toBe(false);
		expect(ownsTarget({})).toBe(false);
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

	it("refuses nullable on the key's field: the field cannot reopen what the relationship refuses", () => {
		const out = schemaIssues(
			line((r) => {
				r.fields.order_id = { type: 'uuid', nullable: true };
			}),
		).join('\n');
		expect(out).toContain(
			"a part always has its owner: 'order_id' is the key of 'part_of' relationship 'order', so its field cannot be 'nullable: true'",
		);
		// The same field without `nullable: true` is fine, and a belongs_to's field may still be nullable.
		expect(schemaIssues(line((r) => (r.fields.order_id = { type: 'uuid', required: true })))).toEqual([]);
		expect(
			schemaIssues(
				line((r) => {
					r.fields.order_id = { type: 'uuid', nullable: true };
					r.relationships.order = { type: 'belongs_to', target: 'order', foreign_key: 'order_id' };
				}),
			),
		).toEqual([]);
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

describe('validateParts (P1–P7)', () => {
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

	// FAM-2: a base row leaves with its child's owner, so an owner chain that comes back through a family is a loop too.
	const part = (r: RawYaml, target: string) => {
		r.relationships = { [target]: { type: 'part_of', target, foreign_key: `${target}_id`, inverse: `${r.entity.name}_parts` } };
		return r;
	};
	const reel = (): RawYaml => ({
		entity: { name: 'reel', plural: 'reels' },
		tenant_scoped: true,
		fields: { tenant_id: { type: 'uuid', required: true } },
	});

	it("P3 — a child's owner that is part of the child's own base", () => {
		const out = errors(doc(), part(memo(), 'reel'), part(reel(), 'doc'));
		expect(out).toContain("P3 — 'reel.relationships.doc' (part_of 'doc', key 'doc_id') closes a cycle: reel → doc → memo → reel.");
		expect(out).toContain('memo → reel → doc → memo');
	});

	it('P3 — a child that is part of its own base', () => {
		expect(errors(doc(), part(memo(), 'doc'))).toContain('memo → doc → memo');
	});

	it("P3 — a base that is part of an owner which is part of the base's child", () => {
		const out = errors(doc((r) => part(r, 'reel')), memo(), part(reel(), 'memo'));
		expect(out).toContain('reel → memo → doc → reel');
	});

	it('P3 — a base that is part of its own child', () => {
		const out = errors(doc((r) => part(r, 'memo')), memo());
		expect(out).toContain("P3 — 'doc.relationships.memo' (part_of 'memo', key 'memo_id') closes a cycle: doc → memo → doc.");
	});

	it('P3 — two bases, each part of a child of the other', () => {
		const page = (): RawYaml => ({ ...memo(), entity: { name: 'page', plural: 'pages' }, inherits: { base: 'book', as: 'page' } });
		const book = (r: RawYaml) => {
			r.entity = { name: 'book', plural: 'books' };
			r.fields.kind.choices = ['page'];
			part(r, 'memo');
		};
		const out = errors(doc((r) => part(r, 'page')), memo(), doc(book), page());
		expect(out).toContain('doc → page → book → memo → doc');
		expect(out).toContain('book → memo → doc → page → book');
	});

	it('P3 — an owner chain that ends is no cycle: a part of a base, a child with an owner of its own', () => {
		const tag = { ...reel(), entity: { name: 'tag', plural: 'tags' } };
		expect(errors(doc(), part(memo(), 'reel'), reel(), part(tag, 'doc'))).toBe('');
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

	it('P4 — the owner has a context and the part has none', () => {
		expect(
			errors(
				order(),
				line((r) => {
					delete r.entity.context;
				}),
			),
		).toContain("'order' is in context 'sales', 'order_line' in none. Declare 'context: sales' on 'order_line'");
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

	it('P5 — both tenant-scoped, on different columns', () => {
		expect(
			errors(
				order(),
				line((r) => {
					r.tenant_scoped = { column: 'org_id' };
					delete r.fields.tenant_id;
					r.fields.org_id = { type: 'uuid', required: true };
				}),
			),
		).toContain("P5 — 'order_line.relationships.order' (part_of 'order', key 'order_id'): a part shares its owner's tenant. 'order' is tenant_scoped on 'tenant_id', 'order_line' is tenant_scoped on 'org_id'");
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

	it('P6 — the owner repeats the inverse edge with a has_one', () => {
		expect(
			errors(
				order((r) => {
					r.relationships = { line: { type: 'has_one', target: 'order_line', foreign_key: 'order_id' } };
				}),
				line(),
			),
		).toContain("P6 — 'order.relationships.line' (has_one 'order_line' over 'order_id') repeats");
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

	it("P7 — the inverse names one of the owner's roles", () => {
		expect(
			errors(
				order((r) => {
					r.roles = { lines: { target: 'contact', cardinality: 'one' } };
				}),
				line(),
			),
		).toContain("'inverse: lines' names 'lines' on 'order', which is already role 'lines'");
	});

	it("P7 — the inverse names one of the owner's family children", () => {
		expect(
			errors(
				doc(),
				memo(),
				line((r) => {
					r.entity.context = undefined;
					r.relationships.order = { type: 'part_of', target: 'doc', foreign_key: 'doc_id', inverse: 'memo' };
				}),
			),
		).toContain("'inverse: memo' names 'memo' on 'doc', which is already its child 'memo'");
	});

	it('P7 — two parts of one owner share an inverse', () => {
		const note = line((r) => {
			r.entity = { name: 'order_note', plural: 'order_notes', context: 'sales' };
		});
		expect(errors(order(), line(), note)).toContain(
			"'inverse: lines' names 'lines' on 'order', which is already the parts 'order_line' (inverse 'lines')",
		);
	});

	it('a family-child part of a family-child owner validates clean', () => {
		const memoItem: RawYaml = {
			entity: { name: 'memo_item', plural: 'memo_items' },
			inherits: { base: 'doc_item', as: 'memo_item' },
			fields: { label: { type: 'string', required: true } },
			relationships: { memo: { type: 'part_of', target: 'memo', foreign_key: 'memo_id', inverse: 'items' } },
		};
		const docItem = doc((r) => {
			r.entity = { name: 'doc_item', plural: 'doc_items' };
			r.fields.kind.choices = ['memo_item'];
		});
		expect(errors(doc(), memo(), docItem, memoItem)).toBe('');
	});
});

describe('the whole-set readers', () => {
	it("partsOf: the parts that name an owner, from the parts' YAML", () => {
		expect(partsOf('order', [order(), line()] as never)).toEqual([
			{ name: 'order_line', relationship: 'order', foreignKey: 'order_id', inverse: 'lines', version: false, readWithOwner: true },
		]);
		expect(partsOf('order_line', [order(), line()] as never)).toEqual([]);
	});

	it('keyPairsOf: a key between two tenant-scoped entities carries the tenant, after its match: columns', () => {
		const both = { own: 'tenant_id', target: 'tenant_id' };
		expect(keyPairsOf({ type: 'part_of' }, both)).toEqual([['tenant_id', 'tenant_id']]);
		expect(keyPairsOf({ type: 'part_of' }, { own: null, target: null })).toEqual([]);
		expect(keyPairsOf({ type: 'belongs_to' }, both)).toEqual([['tenant_id', 'tenant_id']]);
		expect(keyPairsOf({ type: 'belongs_to', cross_tenant: true }, both)).toEqual([]);
		expect(keyPairsOf({ type: 'belongs_to', foreign_key: 'tenant_id' }, both)).toEqual([]);
		expect(keyPairsOf({ type: 'part_of', match: { kind: 'kind' } }, both)).toEqual([
			['kind', 'kind'],
			['tenant_id', 'tenant_id'],
		]);
		// A `match:` that already pins the tenant is not doubled.
		expect(keyPairsOf({ type: 'part_of', match: ['tenant_id'] }, both)).toEqual([['tenant_id', 'tenant_id']]);
	});
});

describe("P7: a part's inverse is no column of its owner", () => {
	/** The line, with its parts under `inverse`. */
	const under = (inverse: string) => line((r) => (r.relationships.order.inverse = inverse));
	const refused = (inverse: string, column: string, owner = "a column of 'order'") =>
		`'inverse: ${inverse}' names '${column}' on 'order', which is already ${owner}`;

	it('a declared field, and a column codegen adds: the id, a timestamp, the tenant, a soft delete, a reference', () => {
		const owner = order((r) => {
			delete r.fields.tenant_id;
			r.behaviors = ['timestamps', 'soft_delete'];
			r.relationships = { placed_by: { type: 'belongs_to', target: 'person', foreign_key: 'placed_by_id' } };
		});
		for (const [inverse, column] of [
			['title', 'title'],
			['id', 'id'],
			['created_at', 'createdAt'],
			['tenant_id', 'tenantId'],
			['deleted_at', 'deletedAt'],
			['placed_by_id', 'placedById'],
		] as const) {
			expect(errors(owner, under(inverse))).toContain(refused(inverse, column));
		}
		expect(errors(owner, under('lines'))).toBe('');
	});

	it("a family child's owner: its own columns, and its base's", () => {
		const part = (inverse: string): RawYaml => ({
			entity: { name: 'attachment', plural: 'attachments' },
			tenant_scoped: true,
			fields: { tenant_id: { type: 'uuid', required: true } },
			relationships: { memo: { type: 'part_of', target: 'memo', foreign_key: 'memo_id', inverse } },
		});
		expect(errors(doc(), memo(), part('body'))).toContain("names 'body' on 'memo', which is already a column of 'memo'");
		expect(errors(doc((r) => (r.fields.title = { type: 'string' })), memo(), part('title'))).toContain(
			"names 'title' on 'memo', which is already a column of its base 'doc'",
		);
		expect(errors(doc(), memo(), part('attachments'))).toBe('');
	});
});
