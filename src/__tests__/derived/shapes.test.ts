/**
 * SHAPES-1 (ADR-048 §3): the schema rules S1–S7, the derivation (`deriveEntityShapes`), its printed form
 * (`shapesLocals`), and the runtime widening of a shape by an allowlisted include (`withInclude`).
 */

import { describe, expect, it } from 'bun:test';

import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { ShapesError, deriveEntityShapes, type ShapesDefinitionInput } from '../../derived/shapes';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { entityLookupFrom } from '../../../templates/_shared/entity-naming.mjs';
import { withEntities } from '../backend/_entity-lookup';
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
// The table's columns, as `deriveTableColumns` would give them: the fields, the keys, and (here) a timestamps pair.
const columnsOf = (def: Def) => [
	{ column: 'id', prop: 'id' },
	...Object.keys((def.fields as Record<string, unknown>) ?? {}).map((c) => ({ column: c, prop: c.replace(/_([a-z])/g, (_m, l: string) => l.toUpperCase()) })),
	...Object.values(def.relationships ?? {})
		.filter((r) => r?.type === 'part_of')
		.map((r) => ({ column: r!.foreign_key!, prop: r!.foreign_key!.replace(/_([a-z])/g, (_m, l: string) => l.toUpperCase()) })),
	{ column: 'created_at', prop: 'createdAt' },
	{ column: 'updated_at', prop: 'updatedAt' },
];
const shapesOf = (def: Def, over: { pagingColumn?: string | null; answerColumns?: readonly string[] | null; parts?: ReturnType<typeof partsOf> } = {}) =>
	deriveEntityShapes({
		definition: def,
		parts: over.parts ?? partsOf(def.entity.name, SET as never),
		lookup,
		// The test's rule: only the key's own nullability (the real one is REL-1's, tested below through the locals).
		referenceOptional: (_name, rel) => rel.nullable === true || (rel.foreign_key === 'vault_id'),
		columns: columnsOf(def),
		answerColumns: over.answerColumns ?? null,
		pagingColumn: over.pagingColumn ?? null,
	});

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
	it('S2 — a name that is not a column of the table, listing the real ones', () => {
		expect(() => shapesOf({ ...order, shapes: { reference: ['nope'] } })).toThrow(
			"S2 — 'order.shapes.reference' names 'nope', which is not a column of 'order'. Columns: title, account_id, vault_id, created_at, updated_at.",
		);
	});

	it('S7 — a column that never leaves the server: no answer could hold it (HTTP-1)', () => {
		const answerColumns = ['id', 'title', 'accountId', 'createdAt', 'updatedAt'];
		for (const shape of ['reference', 'summary']) {
			expect(() => shapesOf({ ...order, shapes: { [shape]: ['title', 'vault_id'] } }, { answerColumns })).toThrow(
				`S7 — 'order.shapes.${shape}' names 'vault_id', which never leaves the server`,
			);
		}
		expect(shapesOf(order, { answerColumns }).answerColumns).toEqual(answerColumns);
	});

	it('a behavior column the YAML never declares is a column a shape may name', () => {
		expect(shapesOf({ ...order, shapes: { summary: ['title', 'updated_at'] } }).summary.columns).toEqual(['id', 'title', 'updatedAt']);
	});

	it("S3 — a part's name (its inverse) is not a column: the parts are read only in detailed", () => {
		let thrown: unknown;
		try {
			shapesOf({ ...order, shapes: { summary: ['lines'] } });
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(ShapesError);
		expect((thrown as Error).message).toBe(
			"S3 — 'order.shapes.summary' names 'lines', the parts 'order_line' (its inverse). A shape lists columns: the parts are read only in 'detailed', in full.",
		);
	});

	it('S3 — a part its owner’s whole read leaves out is asked for by name, and the message says so', () => {
		const logged = { ...line, insert_only: true };
		const versions = { ...line, relationships: { order: { ...line.relationships!['order'], type: 'version_of' } } };
		const refusal = (part: unknown) => {
			try {
				shapesOf({ ...order, shapes: { summary: ['lines'] } }, { parts: partsOf('order', [order, part] as never) });
			} catch (err) {
				return (err as Error).message;
			}
			return 'accepted';
		};
		expect(refusal(logged)).toBe(
			"S3 — 'order.shapes.summary' names 'lines', the parts 'order_line' (its inverse). A shape lists columns: the rows are asked for by name, with an include.",
		);
		expect(refusal(versions)).toBe(
			"S3 — 'order.shapes.summary' names 'lines', the versions 'order_line' (its inverse). A shape lists columns: the rows are asked for by name, with an include.",
		);
	});

	it("a declared summary carries the list's paging column, as it carries id", () => {
		expect(shapesOf(order, { pagingColumn: 'created_at' }).summary.columns).toEqual(['id', 'title', 'createdAt']);
		// Not doubled when listed, and an undeclared summary is every column anyway.
		expect(shapesOf({ ...order, shapes: { summary: ['created_at'] } }, { pagingColumn: 'created_at' }).summary.columns).toEqual(['id', 'createdAt']);
		expect(shapesOf(account, { pagingColumn: 'created_at' }).summary.columns).toBeNull();
	});

	it('a family child reads flat; every other entity is shaped', () => {
		expect(shapesOf(order).readSurface).toBe('shaped');
		expect(shapesOf({ ...account, shapes: undefined, inherits: 'party' }).readSurface).toBe('flat');
	});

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

	it("a to-one role is a reference hop, keyed and originated by the role (declared or merged); a many-role is none", () => {
		const withRole = {
			...order,
			roles: {
				host: { target: 'account', cardinality: 'one' },
				attendees: { target: 'account', cardinality: 'many', via: 'account_order' },
			},
		} as Def;
		const hops = shapesOf(withRole).detailed.hops;
		expect(hops.map((h) => h.key)).toEqual(['account', 'vault', 'host', 'lines']);
		expect(hops.find((h) => h.key === 'host')).toMatchObject({ kind: 'reference', target: 'account', origin: 'order.roles.host' });
		expect(shapesOf(withRole).summary.hops.map((h) => h.key)).toEqual(['account', 'vault', 'host']);
		const merged = {
			...order,
			relationships: { ...order.relationships, host: { type: 'belongs_to', target: 'account', foreign_key: 'host_account_id', role: 'host' } },
		} as Def;
		expect(shapesOf(merged).detailed.hops).toEqual(shapesOf({ ...order, roles: { host: { target: 'account', cardinality: 'one' } } } as Def).detailed.hops);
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
			outputSchema: 'OrderOutputSchema',
			outputDto: 'OrderOutputDto',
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

	// PEOPLE-1: `seen_through` shows a person's reference, though they have no way in.
	const withPerson = (person: Partial<Def>, ...more: Def[]) => {
		const user = { ...vault, entity: { name: 'user', plural: 'users' }, fields: { name: { type: 'string' }, email: { type: 'string' } }, shapes: { reference: ['name'] }, ...person } as Def;
		const badge: Def = { ...vault, entity: { name: 'badge', plural: 'badges' }, relationships: { order: { type: 'part_of', target: 'order', foreign_key: 'order_id', inverse: 'badges' } as never } };
		const paid: Def = { ...order, relationships: { ...order.relationships, paid_by: { type: 'belongs_to', target: more[0]?.entity.name ?? 'user', foreign_key: 'paid_by_id' } } };
		const set = [account, vault, paid, user, badge, ...more];
		const find = (name: string) => set.find((d) => d.entity.name === name) ?? null;
		const facts = deriveEntityShapes({ definition: paid, parts: partsOf('order', set as never), lookup: find, referenceOptional: () => true, columns: columnsOf(paid), answerColumns: null, pagingColumn: null });
		return shapesLocals({
			facts,
			entityName: 'order',
			entityBlock: paid.entity,
			modulesDir: 'src/modules',
			entityLookup: (name: string) => find(name)?.entity ?? null,
			outputSchema: 'OrderOutputSchema',
			outputDto: 'OrderOutputDto',
		});
	};

	it("a person's reference is in every HTTP read; without 'seen_through' it is in none; a closed part stays out either way", () => {
		const p = withPerson({ seen_through: 'member' });
		expect(p.http.detailed).toBe('{ with: { account: AccountReference, paidBy: UserReference } }');
		expect(p.http.summary).toBe('{ columns: { id: true, title: true }, with: { account: AccountReference, paidBy: UserReference } }');
		expect(p.internal.detailed).toContain('badges: ');
		expect(withPerson({}).http.detailed).toBe('{ with: { account: AccountReference } }');
	});

	it('a kind of a person is one too, by its base', () => {
		const staff = { entity: { name: 'staff', plural: 'staff_members' }, inherits: 'user', api: false } as Def;
		expect(withPerson({ seen_through: 'member' }, staff).http.detailed).toBe('{ with: { account: AccountReference, paidBy: StaffReference } }');
		expect(withPerson({}, staff).http.detailed).toBe('{ with: { account: AccountReference } }');
	});

	it("a part's own api: false hop is dropped from the owner's HTTP read, through the part's http.asPart", () => {
		const partWithVault: Def = {
			...line,
			relationships: { ...line.relationships, vault: { type: 'belongs_to', target: 'vault', foreign_key: 'vault_id' } },
			fields: { ...(line.fields as object), vault_id: { type: 'uuid' } },
		};
		const p = printed(partWithVault);
		expect(p.internal.asPart).toBe('{ with: { account: AccountReference, vault: VaultReference } }');
		expect(p.http.asPart).toBe('{ with: { account: AccountReference } }');
	});

	it("an api: false part is left out of its owner's HTTP read", () => {
		const SET2 = [account, vault, order, { ...line, api: false }];
		const lookup2 = (name: string) => SET2.find((d) => d.entity.name === name) ?? null;
		const p = shapesLocals({
			facts: deriveEntityShapes({
				definition: order,
				parts: partsOf('order', SET2 as never),
				lookup: lookup2,
				referenceOptional: () => false,
				columns: columnsOf(order),
				answerColumns: null,
				pagingColumn: null,
			}),
			entityName: 'order',
			entityBlock: order.entity,
			modulesDir: 'src/modules',
			entityLookup: (name: string) => lookup2(name)?.entity ?? null,
			outputSchema: 'OrderOutputSchema',
			outputDto: 'OrderOutputDto',
		});
		expect(p.internal.detailed).toContain('lines: OrderLineShapes.asPart');
		expect(p.http.detailed).not.toContain('lines');
		expect(p.schemas.detailed.expr).not.toContain('lines');
	});

	it('the read routes document the shape bodies; a family child documents its flat output', () => {
		expect(printed(order).readBodies.detailedDto).toBe('OrderDetailedDto');
		expect(printed(order).readBodies.openApiSchemas.map((s: { kind: string }) => s.kind)).toEqual(['summary', 'detailed']);
		const child = { ...account, shapes: undefined, inherits: 'party' } as Def;
		const flat = shapesLocals({
			facts: shapesOf(child),
			entityName: 'account',
			entityBlock: child.entity,
			modulesDir: 'src/modules',
			entityLookup: (name: string) => lookup(name)?.entity ?? null,
			outputSchema: 'AccountOutputSchema',
			outputDto: 'AccountOutputDto',
		}).readBodies;
		expect(flat).toEqual({ summaryDto: 'AccountOutputDto', detailedDto: 'AccountOutputDto', openApiSchemas: [] });
	});

	it('a part with nothing to nest is the whole row', () => {
		const bare: Def = { ...line, relationships: { order: line.relationships!.order } };
		expect(
			shapesLocals({
				facts: deriveEntityShapes({ definition: bare, parts: [], lookup, referenceOptional: () => false, columns: columnsOf(bare), answerColumns: null, pagingColumn: null }),
				entityName: 'order_line',
				entityBlock: bare.entity,
				modulesDir: 'src/modules',
				entityLookup: (name: string) => lookup(name)?.entity ?? null,
				outputSchema: 'OrderLineOutputSchema',
				outputDto: 'OrderLineOutputDto',
			}).internal.asPart,
		).toBe('true');
	});
});

describe("a reference's nullability is REL-1's (the locals, end to end)", () => {
	const account2 = { entity: { name: 'account', plural: 'accounts' }, fields: { name: { type: 'string' } }, behaviors: ['soft_delete'] };
	const contact2 = {
		entity: { name: 'contact', plural: 'contacts' },
		fields: { email: { type: 'string', required: true }, account_id: { type: 'uuid', required: true } },
		relationships: { account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
		behaviors: [],
	};
	const localsOf = (target: Record<string, unknown>) =>
		buildBackendLocals(contact2, {
			...withEntities(),
			entityLookup: entityLookupFrom([target.entity as never, contact2.entity], { definitions: [target, contact2] as never }),
		}) as { shapes: { schemas: { detailed: { expr: string } } } };

	it('a NOT NULL key onto a soft-delete target is nullable: the hop can drop a deleted row', () => {
		expect(localsOf(account2).shapes.schemas.detailed.expr).toContain('account: AccountReferenceSchema.nullable()');
	});

	it('the same key onto a target nothing can drop is not', () => {
		expect(localsOf({ ...account2, behaviors: [] }).shapes.schemas.detailed.expr).toContain('account: AccountReferenceSchema }');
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

	it('an include over a reference keeps the columns it asks for: never the whole row of an entity that keeps some back (HTTP-1)', () => {
		const columns = { id: true, name: true, note: true };
		expect(withInclude(shape, { account: { columns } }).with.account).toEqual({ columns } as never);
		expect(withInclude(shape, { account: { columns, with: { owner: true } } }).with.account).toEqual({ columns, with: { owner: true } } as never);
		// A part keeps the hops the shape reads, and takes the include's columns.
		expect(withInclude(shape, { lines: { columns } }).with.lines).toEqual({ columns, with: shape.with.lines.with } as never);
	});
});
