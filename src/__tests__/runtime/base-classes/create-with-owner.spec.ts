/**
 * PART-4: a generated part's `createWithOwner`, over its generated repository and its owner's, on a database that only
 * writes down what reaches it. It takes only the row the owner's `create` returned on the same transaction, saves it
 * under that owner and its tenant, through `createRow`, and asks before it writes anything. The owner's create use case
 * asks every permission before its first write.
 */
import { beforeAll, describe, expect, it } from 'bun:test';

import { asActor } from '../../../../runtime/access/testing';
import { madeRowId, rememberMadeRow } from '../../../../runtime/base-classes/made-rows';
import { placeOf } from '../../../../runtime/each-at';
import { ForbiddenError } from '../../../../runtime/errors';
import { MemoryEventBus } from '../../../../runtime/subsystems/events/event-bus.memory-backend';
import { evaluate } from '../../derived/_evaluate';
import { renderAllBackendFiles } from '../../derived/_render';
import type { DefinitionSet } from '../../derived/_inputs';

const TENANT = '00000000-0000-4000-8000-0000000000aa';
const OTHER = '00000000-0000-4000-8000-0000000000bb';
const HOLDS = ['purchase.create'];
const NAME = { name: { type: 'string', required: true } };
const scoped = { behaviors: ['user_tracking'], fields: { tenant_id: { type: 'uuid', required: true, index: true }, ...NAME } };
const set = {
	entities: [
		{ entity: { name: 'purchase', plural: 'purchases' }, tenant_scoped: true, ...scoped },
		{
			entity: { name: 'line', plural: 'lines' },
			tenant_scoped: true,
			...scoped,
			relationships: { purchase: { type: 'part_of', target: 'purchase', foreign_key: 'purchase_id', inverse: 'lines' } },
		},
	],
	junctions: [],
} as unknown as DefinitionSet;

type Row = Record<string, unknown> & { id: string };
type Service = Record<string, (...args: unknown[]) => any> & { eventBus: unknown };
type Built = new (part: unknown) => Service;

/** A database that keeps what is inserted, and drops it when the transaction fails. */
function database() {
	const rows: Row[] = [];
	const handle = () => ({
		query: { purchases: {}, lines: {} },
		insert: () => ({
			values: (values: Record<string, unknown>) => ({
				returning: async () => {
					const row = { id: `row-${rows.length + 1}`, ...values };
					rows.push(row);
					return [row];
				},
			}),
		}),
		// The one read is of the owner a part is put under: it is there.
		select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: 'there' }] }) }) }),
		transaction: (fn: (tx: unknown) => unknown): unknown => db.transaction(fn),
	});
	const db = {
		...handle(),
		transaction: async (fn: (tx: unknown) => unknown): Promise<unknown> => {
			const before = rows.length;
			try {
				return await fn(handle());
			} catch (err) {
				rows.length = before;
				throw err;
			}
		},
	};
	return { db, rows };
}

describe("a part saved in its owner's create", () => {
	let Purchases: Built;
	let Lines: Built;
	let PurchaseRepository: Built;
	let LineRepository: Built;

	beforeAll(async () => {
		const files = renderAllBackendFiles(set, ['purchase', 'line']);
		files.set('src/generated/relations.ts', 'export const PURCHASES_SCOPE = {};\nexport const LINES_SCOPE = {};\nexport const CASCADES = {};\n');
		const load = async (path: string, name: string) => (await evaluate(files, `src/modules/${path}.ts`))[name] as Built;
		Purchases = await load('purchases/purchase.service', 'PurchaseService');
		Lines = await load('lines/line.service', 'LineService');
		PurchaseRepository = await load('purchases/purchase.repository', 'PurchaseRepository');
		LineRepository = await load('lines/line.repository', 'LineRepository');
	});

	function app(LineService: Built = Lines) {
		const { db, rows } = database();
		const bus = new MemoryEventBus();
		const published: string[] = [];
		bus.publishMany = async (events) => void published.push(...events.map((e) => e.type));
		const purchases = Object.assign(new Purchases(new PurchaseRepository(db)), { eventBus: bus });
		const lines = Object.assign(new LineService(new LineRepository(db)), { eventBus: bus });
		return { purchases, lines, rows, published };
	}

	const as = <T>(fn: () => Promise<T>, holds = HOLDS, tenantId = TENANT) => asActor({ holds, tenantId }, fn);
	const message = (run: Promise<unknown>) => run.then(() => 'saved', (err: Error) => err.message);
	const REFUSED = /takes the row that purchase's create returned on this same transaction/;

	it('saves the part under the owner, in its tenant, with its user and its events', async () => {
		const { purchases, lines, rows, published } = app();
		await as(() =>
			purchases.inTransaction!(async (tx: unknown) => {
				const purchase = await purchases.create!({ name: 'p' }, tx);
				await lines.createWithOwner!(purchase, { name: 'l' }, tx);
			}),
		);
		expect(rows[1]).toMatchObject({ purchaseId: rows[0]!.id, tenantId: TENANT, userId: rows[0]!['userId'], name: 'l' });
		expect(published).toEqual(['purchase.created', 'line.created']);
	});

	it("gives the part its owner's user, not the requester's, when it names none", async () => {
		const SOMEBODY = '00000000-0000-4000-8000-0000000000cc';
		const { purchases, lines, rows } = app();
		await asActor({ holds: HOLDS, tenantId: TENANT, scope: 'superuser' }, () =>
			purchases.inTransaction!(async (tx: unknown) => {
				const purchase = await purchases.create!({ name: 'p', userId: SOMEBODY }, tx);
				await lines.createWithOwner!(purchase, { name: 'l' }, tx);
				await lines.createWithOwner!(purchase, { name: 'm', userId: undefined }, tx);
			}),
		);
		expect(rows.map((r) => r['userId'])).toEqual([SOMEBODY, SOMEBODY, SOMEBODY]);
	});

	it('refuses a row read back, a copy, and another transaction’s row', async () => {
		const { purchases, lines, rows } = app();
		await as(async () => {
			let kept: Row | undefined;
			await purchases.inTransaction!(async (tx: unknown) => {
				kept = await purchases.create!({ name: 'p' }, tx);
				for (const row of [{ ...kept! }, { ...rows[0]! }]) {
					expect(await message(lines.createWithOwner!(row, { name: 'l' }, tx))).toMatch(REFUSED);
				}
			});
			await purchases.inTransaction!(async (tx: unknown) => {
				expect(await message(lines.createWithOwner!(kept, { name: 'l' }, tx))).toMatch(REFUSED);
			});
		});
		expect(rows.length).toBe(1);
	});

	it('refuses the row of a transaction that was rolled back', async () => {
		const { purchases, lines, rows } = app();
		await as(async () => {
			let kept: Row | undefined;
			await message(
				purchases.inTransaction!(async (tx: unknown) => {
					kept = await purchases.create!({ name: 'p' }, tx);
					throw new Error('no');
				}),
			);
			await purchases.inTransaction!(async (tx: unknown) => {
				expect(await message(lines.createWithOwner!(kept, { name: 'l' }, tx))).toMatch(REFUSED);
			});
		});
		expect(rows).toEqual([]);
	});

	it("takes only the owner's row, not another entity's", () => {
		const tx = {};
		const row = { id: 'x' };
		rememberMadeRow(tx, row, 'line');
		expect(madeRowId(tx, row, 'purchase')).toBeUndefined();
		expect(madeRowId(tx, row, 'line')).toBe('x');
	});

	it("an owner's `createRow` override that returns another object is refused, in words that say why", async () => {
		const { purchases, lines } = app();
		const inner = (purchases as any).createRow.bind(purchases);
		(purchases as any).createRow = async (...args: unknown[]) => ({ ...(await inner(...args)) });
		await as(() =>
			purchases.inTransaction!(async (tx: unknown) => {
				const purchase = await purchases.create!({ name: 'p' }, tx);
				expect(await message(lines.createWithOwner!(purchase, { name: 'l' }, tx))).toMatch(/override of `createRow` returned another object/);
			}),
		);
	});

	it("the id is the one the row was made with, and the owner's tenant is put in: another tenant's is refused", async () => {
		const { purchases, lines, rows } = app();
		await as(() =>
			purchases.inTransaction!(async (tx: unknown) => {
				const purchase = await purchases.create!({ name: 'p' }, tx);
				const made = purchase.id;
				purchase.id = 'changed';
				await lines.createWithOwner!(purchase, { name: 'l' }, tx);
				expect(rows[1]!['purchaseId']).toBe(made);
				purchase.tenantId = OTHER;
				expect(await message(lines.createWithOwner!(purchase, { name: 'l' }, tx))).toContain(OTHER);
			}),
		);
		expect(rows.length).toBe(2);
	});

	it("runs the part's own `createRow` override", async () => {
		class Stamped extends (Lines as any) {
			createRow(input: Record<string, unknown>, tx: unknown) {
				return super.createRow({ ...input, name: `${input['name']}!` }, tx);
			}
		}
		const { purchases, lines, rows } = app(Stamped as unknown as Built);
		await as(() => purchases.inTransaction!(async (tx: unknown) => lines.createWithOwner!(await purchases.create!({ name: 'p' }, tx), { name: 'l' }, tx)));
		expect(rows[1]!['name']).toBe('l!');
	});

	it('asks before it writes or publishes, and can be asked first', async () => {
		const { purchases, lines, rows, published } = app();
		await as(() =>
			purchases.inTransaction!(async (tx: unknown) => {
				const purchase = await purchases.create!({ name: 'p' }, tx);
				await asActor({ holds: ['purchase.update'], tenantId: TENANT }, async () => {
					await expect(lines.createWithOwner!(purchase, { name: 'l' }, tx)).rejects.toBeInstanceOf(ForbiddenError);
					expect(() => lines.requireCreateWithOwner!()).toThrow(ForbiddenError);
				});
			}),
		);
		expect({ rows: rows.length, published }).toEqual({ rows: 1, published: ['purchase.created'] });
	});
});

describe("the owner's create use case", () => {
	/** The generated services and use case over `lines` declared as `extra` says, on the database above and the memory bus. */
	async function app(extra: object = {}) {
		const entities = set.entities.map((d) => (d.entity.name === 'line' ? { ...d, ...extra } : d));
		const files = renderAllBackendFiles({ entities, junctions: [] } as unknown as DefinitionSet, ['purchase', 'line']);
		files.set('src/generated/relations.ts', 'export const PURCHASES_SCOPE = {};\nexport const LINES_SCOPE = {};\nexport const CASCADES = {};\n');
		const load = async (path: string, name: string) => (await evaluate(files, `src/modules/${path}.ts`))[name] as new (...args: unknown[]) => Service;
		const { db, rows } = database();
		const bus = new MemoryEventBus();
		const published: string[] = [];
		bus.publishMany = async (events) => void published.push(...events.map((e) => e.type));
		const service = async (module: string, name: string) =>
			Object.assign(new (await load(`${module}.service`, `${name}Service`))(new (await load(`${module}.repository`, `${name}Repository`))(db)), { eventBus: bus });
		const purchases = await service('purchases/purchase', 'Purchase');
		const lines = await service('lines/line', 'Line');
		const create = new (await load('purchases/use-cases/create-purchase.use-case', 'CreatePurchaseUseCase'))(purchases, lines);
		return { create, lines, rows, published };
	}
	const as = <T>(holds: string[], fn: () => Promise<T>) => asActor({ holds, tenantId: TENANT }, fn);
	const body = { name: 'p', lines: [{ name: 'a' }, { name: 'b' }] };

	it("saves lines, in the order sent, for a role with the owner's create alone, which the line's own create refuses", async () => {
		const { create, lines, rows } = await app();
		await as(['purchase.create'], () => create.execute!(body));
		expect(rows.map((r) => r['name'])).toEqual(['p', 'a', 'b']);
		await as(['purchase.create'], () => expect(lines.create!({ name: 'c', purchaseId: rows[0]!.id })).rejects.toBeInstanceOf(ForbiddenError));
		expect(rows.length).toBe(3);
	});

	it('keeps nothing when a line is refused after the owner and a line are written, and says which line', async () => {
		const { create, lines, rows } = await app();
		const inner = (lines as any).createRow.bind(lines);
		(lines as any).createRow = (input: Record<string, unknown>, tx: unknown) => {
			if (input['name'] === 'b') throw new ForbiddenError('not this one');
			return inner(input, tx);
		};
		let refusal: unknown;
		await as(['purchase.create'], () => create.execute!(body).catch((err: unknown) => (refusal = err)));
		expect(refusal).toBeInstanceOf(ForbiddenError);
		expect(placeOf(refusal)).toBe('lines.1');
		expect(rows).toEqual([]);
	});

	it("a part with a create of its own is refused before the owner is written or any event goes out", async () => {
		const { create, rows, published } = await app({ permissions: ['create'] });
		await as(['purchase.create'], () => expect(create.execute!(body)).rejects.toBeInstanceOf(ForbiddenError));
		expect({ rows: rows.length, published }).toEqual({ rows: 0, published: [] });
		await as(['purchase.create', 'line.create'], () => create.execute!(body));
		expect(published).toEqual(['purchase.created', 'line.created', 'line.created']);
	});
});
