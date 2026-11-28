/**
 * SHAPES-1 (ADR-048 §3): the schema rules S1–S6, the derivation (`deriveEntityShapes`), its printed form
 * (`shapesLocals`), and the runtime widening of a shape by an allowlisted include (`withInclude`).
 */

import { describe, expect, it } from 'bun:test';

import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { deriveEntityShapes, type ShapesDefinitionInput } from '../../derived/shapes';
import { partsOf } from '../../schema/parts';
import { shapesLocals } from '../../../templates/_shared/shapes.mjs';
import { withInclude } from '../../../runtime/http/includes';

type Def = ShapesDefinitionInput & Record<string, unknown>;

const account: Def = {
	entity: { name: 'account', plural: 'accounts' },
	fields: { name: { type: 'string', required: true }, secret_note: { type: 'string' } },
	shapes: { reference: ['name'] },
};
const vault: Def = { entity: { name: 'vault', plural: 'vaults' }, fields: { key: { type: 'string' } }, api: false };
const order: Def = {
	entity: { name: 'order', plural: 'orders' },
	fields: { title: { type: 'string', required: true }, account_id: { type: 'uuid' }, vault_id: { type: 'uuid', nullable: true } },
	relationships: {
		account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' },
		vault: { type: 'belongs_to', target: 'vault', foreign_key: 'vault_id' },
	},
	shapes: { summary: ['title'] },
};
const line: Def = {
	entity: { name: 'order_line', plural: 'order_lines' },
	fields: { sku: { type: 'string', required: true } },
	relationships: {
		order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'lines' } as never,
		account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' },
	},
};
const SET = [account, vault, order, line];
const lookup = (name: string) => SET.find((d) => d.entity.name === name) ?? null;
const shapesOf = (def: Def) => deriveEntityShapes({ definition: def, parts: partsOf(def.entity.name, SET as never), lookup });

function schemaErrors(def: Record<string, unknown>): string {
	const r = EntityDefinitionSchema.safeParse(def);
	return r.success ? '' : r.error.issues.map((i) => i.message).join('\n');
}

describe('the schema: what a shape may name (S1–S6)', () => {
	it('a reference and a summary of columns parse', () => {
		expect(schemaErrors({ ...order, shapes: { reference: ['title'], summary: ['title', 'account_id'] } })).toBe('');
	});

	it('S1 — detailed is derived, never written', () => {
		expect(schemaErrors({ ...order, shapes: { detailed: ['title'] } })).toContain("S1 — 'shapes.detailed' cannot be written");
	});

	it('S2 — a name that is not a column', () => {
		expect(schemaErrors({ ...order, shapes: { reference: ['nope'] } })).toContain(
			"S2 — 'order.shapes.reference' names 'nope', which is not a column of 'order'. Columns: title, account_id, vault_id.",
		);
	});

	it('S3 — a relationship name', () => {
		expect(schemaErrors({ ...order, shapes: { summary: ['account'] } })).toContain(
			"S3 — 'order.shapes.summary' names 'account', a relationship or role",
		);
	});

	it('S4 — id, which every shape carries', () => {
		expect(schemaErrors({ ...order, shapes: { reference: ['id'] } })).toContain("S4 — 'order.shapes.reference' lists 'id'");
	});

	it('S5 — a name listed twice', () => {
		expect(schemaErrors({ ...order, shapes: { reference: ['title', 'title'] } })).toContain(
			"S5 — 'order.shapes.reference' lists 'title' twice.",
		);
	});

	it('S6 — shapes on a family child', () => {
		expect(
			schemaErrors({ entity: { name: 'memo', plural: 'memos' }, inherits: 'doc', fields: { body: { type: 'string' } }, shapes: { reference: ['body'] } }),
		).toContain("S6 — 'memo' is a family child (inherits:)");
	});
});

describe('deriveEntityShapes', () => {
	it('reference: the id plus the listed columns, { id } when none are declared', () => {
		expect(shapesOf(account).reference.columns).toEqual(['id', 'name']);
		expect(shapesOf(vault).reference.columns).toEqual(['id']);
	});

	it('summary: the listed columns (every column when none), and every referred entity as its reference', () => {
		const s = shapesOf(order).summary;
		expect(s.columns).toEqual(['id', 'title']);
		expect(s.hops.map((h) => [h.key, h.kind, h.target])).toEqual([
			['account', 'reference', 'account'],
			['vault', 'reference', 'vault'],
		]);
		expect(shapesOf(account).summary.columns).toBeNull();
	});

	it("detailed: the owner's parts in full, though the owner's YAML never names them", () => {
		expect(shapesOf(order).detailed.hops.map((h) => [h.key, h.kind])).toEqual([
			['account', 'reference'],
			['vault', 'reference'],
			['lines', 'part'],
		]);
		expect(shapesOf(order).asPart).toBeNull();
	});

	it('asPart: a part without its edge back to the owner; read alone, a part carries its owner as a reference', () => {
		const s = shapesOf(line);
		expect(s.detailed.hops.map((h) => h.key)).toEqual(['order', 'account']);
		expect(s.asPart?.hops.map((h) => h.key)).toEqual(['account']);
	});

	it('marks a hop to an api: false entity, and a nullable key', () => {
		const vaultHop = shapesOf(order).detailed.hops.find((h) => h.key === 'vault');
		expect(vaultHop).toMatchObject({ exposed: false, nullable: true });
		expect(shapesOf(order).detailed.hops.find((h) => h.key === 'account')).toMatchObject({ exposed: true, nullable: false });
	});

	it('a cardinality: one role is a reference, with its YAML path', () => {
		const withRole = { ...order, roles: { host: { target: 'account', cardinality: 'one' } } } as Def;
		expect(shapesOf(withRole).detailed.hops.find((h) => h.key === 'host')?.origin).toBe('order.roles.host');
	});
});

describe('the printed shapes (shapesLocals)', () => {
	const printed = (def: Def) =>
		shapesLocals({
			facts: shapesOf(def),
			entityName: def.entity.name,
			entityBlock: def.entity,
			modulesDir: 'src/modules',
			entityLookup: (name: string) => lookup(name)?.entity ?? null,
			hasTimestamps: false,
			outputSchema: 'OrderOutputSchema',
		});

	it("nests the parts' asPart and the references' leaves, importing each", () => {
		const p = printed(order);
		expect(p.internal.detailed).toBe('{ with: { account: AccountReference, vault: VaultReference, lines: OrderLineShapes.asPart } }');
		expect(p.imports).toContainEqual({ from: '../order-lines/order-line.shapes', names: ['OrderLineAsPartSchema', 'OrderLineShapes'] });
	});

	it('the HTTP default drops the hop to an api: false entity; the internal one keeps it', () => {
		const p = printed(order);
		expect(p.http.detailed).toBe('{ with: { account: AccountReference, lines: OrderLineShapes.http.asPart } }');
		expect(p.http.summary).toBe('{ columns: { id: true, title: true }, with: { account: AccountReference } }');
		expect(p.internal.summary).toContain('vault: VaultReference');
	});

	it('a declared summary carries the paging key on an entity with timestamps', () => {
		const p = shapesLocals({
			facts: shapesOf(order),
			entityName: 'order',
			entityBlock: order.entity,
			modulesDir: 'src/modules',
			entityLookup: (name: string) => lookup(name)?.entity ?? null,
			hasTimestamps: true,
			outputSchema: 'OrderOutputSchema',
		});
		expect(p.internal.summary).toContain('columns: { id: true, title: true, createdAt: true }');
	});

	it('a part with nothing to nest is the whole row', () => {
		const bare: Def = { ...line, relationships: { order: line.relationships!.order } };
		expect(
			shapesLocals({
				facts: deriveEntityShapes({ definition: bare, parts: [], lookup }),
				entityName: 'order_line',
				entityBlock: bare.entity,
				modulesDir: 'src/modules',
				entityLookup: (name: string) => lookup(name)?.entity ?? null,
				hasTimestamps: false,
				outputSchema: 'OrderLineOutputSchema',
			}).internal.asPart,
		).toBe('true');
	});
});

describe('withInclude: a shape widened by an allowlisted include', () => {
	const shape = { columns: { id: true }, with: { account: { columns: { id: true, name: true } }, lines: { with: { account: { columns: { id: true } } } } } } as const;

	it('returns the shape itself when nothing was asked for', () => {
		expect(withInclude(shape, undefined)).toBe(shape);
	});

	it('widens a reference to the full row, deepens a part, adds a new relation, and never mutates the shape', () => {
		const out = withInclude(shape, { account: true, lines: { with: { product: true } }, contacts: true }) as unknown as Record<string, unknown>;
		expect(out).toEqual({
			columns: { id: true },
			with: {
				account: true,
				lines: { with: { account: { columns: { id: true } }, product: true } },
				contacts: true,
			},
		});
		expect(shape.with.account).toEqual({ columns: { id: true, name: true } });
	});
});
