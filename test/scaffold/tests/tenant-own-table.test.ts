/**
 * TEN-2 against real Postgres: Ann and Bob each have a household, Ann knows the id of Bob's, and holds every permission
 * there is on a household. To her his doesn't exist: she can't list, get, search, rename, delete or upsert it, nor what
 * is in it.
 *
 * It needs the scaffold's database and nothing the scaffold generates. With no database it fails: it has no skip, so it
 * can't pass without having run. Its tables are in a schema of its own, dropped at the end.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { defineRelations, eq, ilike, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import { scaffoldDatabaseUrl } from '../harness-env';
import { testAccess } from '../../../runtime/access/testing';
import { OutOfScopeWriteError } from '../../../runtime/base-classes/inheritance';
import { hopScope, tableScope } from '../../../runtime/base-classes/scope-filters';
import { scopedClient } from '../../../runtime/base-classes/scoped-client';
import {
	CrossTenantWriteError,
	MissingTenantIdError,
	NOBODY,
	systemActor,
	withAllTenants,
	withNoRequester,
	withRequester,
} from '../../../runtime/base-classes/tenant-context';
import { MissingReferenceError } from '../../../runtime/db-constraint-errors';
import { MemoryEventBus } from '../../../runtime/subsystems/events/event-bus.memory-backend';
import { feedRule } from '../../../runtime/sync/feed-rule';
import {
	as,
	DDL,
	EVERY_GRANT,
	homes,
	HomeRepository,
	HouseholdRepository,
	households,
	HOUSEHOLDS_SCOPE,
	HouseholdService,
	houseRules,
	HouseRulesRepository,
	InvoiceRepository,
	invoices,
	INVOICES_SCOPE,
	notices,
	NoticeRepository,
	OpenHouseRulesRepository,
	RoomRepository,
	rooms,
	RuleRepository,
	rules,
	SCHEMA,
	type Household,
} from '../../../src/__tests__/runtime/base-classes/_household';

const NO_ROW = '99999999-9999-4999-8999-999999999999';

let pool: Pool;
let db: NodePgDatabase;
let repo: HouseholdRepository;
let service: HouseholdService;
let bus: MemoryEventBus;
/** Whose household each is, and its id. */
let ann: string;
let bob: string;

const everyone = () => db.select().from(households).orderBy(households.name);
const bobs = async () => (await db.select().from(households).where(eq(households.id, bob)))[0]!;
const outcome = (run: Promise<unknown>) => run.then((value) => value, (err: unknown) => err);

beforeAll(async () => {
	pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
	db = drizzle({ client: pool });
	await pool.query(`drop schema if exists ${SCHEMA} cascade; create schema ${SCHEMA}; set search_path to ${SCHEMA}; ${DDL} set search_path to default;`);
	repo = new HouseholdRepository(db as never);
});
afterAll(async () => {
	try {
		await pool.query(`drop schema if exists ${SCHEMA} cascade`);
	} finally {
		await pool.end();
	}
});
beforeEach(async () => {
	await db.execute(sql.raw(`truncate ${SCHEMA}.households cascade`));
	const made = await db
		.insert(households)
		.values([
			{ slug: 'anns', name: 'Home of Ann', provider: 'crm', externalId: 'x-ann' },
			{ slug: 'bobs', name: 'Home of Bob', provider: 'crm', externalId: 'x-bob' },
		])
		.returning();
	[ann, bob] = made.map((row) => row.id) as [string, string];
	bus = new MemoryEventBus(testAccess(), { backend: 'memory', multiTenant: true });
	service = new HouseholdService(repo);
	Object.assign(service, { eventBus: bus });
});

describe("Ann, who knows the id of Bob's household", () => {
	test('lists, counts and searches her own alone', async () => {
		await as(ann, async () => {
			expect((await service.list()).map((row) => row.id)).toEqual([ann]);
			expect(await service.count()).toBe(1);
			expect((await service.list({ where: (t: typeof households) => ilike(t.name, '%home%') })).map((row) => row.id)).toEqual([ann]);
			expect(await service.list({ where: (t: typeof households) => eq(t.slug, 'bobs') })).toEqual([]);
			expect(await service.count((t) => eq(t.slug, 'bobs'))).toBe(0);
		});
	});

	test('gets hers by id, and nothing by his', async () => {
		await as(ann, async () => {
			expect((await service.findById(ann))?.name).toBe('Home of Ann');
			expect(await service.findById(bob)).toBeNull();
			expect(await service.exists(bob)).toBe(false);
			expect((await service.findByIds([bob, ann])).map((row) => row.id)).toEqual([ann]);
		});
	});

	test("renames and deletes her own; his is answered as an id that names no row, and stays as it was", async () => {
		const before = await bobs();
		await as(ann, async () => {
			expect((await service.update(ann, { name: 'Ours' })).name).toBe('Ours');
			for (const write of [(id: string) => service.update(id, { name: 'Taken' }), (id: string) => service.delete(id)]) {
				const his = (await outcome(write(bob))) as Error;
				const none = (await outcome(write(NO_ROW))) as Error;
				expect(his.message).toBe(`Household ${bob} not found`);
				expect([his.constructor, his.message.replace(bob, '')]).toEqual([none.constructor, none.message.replace(NO_ROW, '')]);
			}
			expect(await repo.update(bob, { name: 'Taken' })).toBeNull();
			expect(await repo.delete(bob)).toBeNull();
			expect(await repo.findForWrite(bob, {})).toBeNull();
			await service.delete(ann);
			expect(await service.findById(ann)).toBeNull();
		});
		expect(await bobs()).toEqual(before);
	});

	test("can't bring his deleted one back, and he can", async () => {
		await as(bob, () => service.delete(bob));
		expect(await as(ann, () => repo.restore(bob))).toBeNull();
		expect((await bobs()).deletedAt).not.toBeNull();
		expect((await as(bob, () => repo.restore(bob)))?.id).toBe(bob);
	});

	test('a tenant id in the body of an update changes nothing', async () => {
		const before = await everyone();
		await as(ann, async () => {
			await expect(service.update(ann, { id: bob, name: 'Taken' })).rejects.toBeInstanceOf(CrossTenantWriteError);
			await expect(service.update(ann, { id: NO_ROW })).rejects.toBeInstanceOf(CrossTenantWriteError);
			await expect(service.update(bob, { id: ann, name: 'Taken' })).rejects.toThrow('not found');
		});
		expect(await everyone()).toEqual(before);
		// The column every other table has is none of this one's.
		await as(ann, () => service.update(ann, { householdId: bob, motto: 'ours' } as Partial<Household>));
		expect(await everyone()).toMatchObject([{ id: ann, motto: 'ours' }, { id: bob, motto: null }]);
		// Her own, sent back with the rest of the row, is no other tenant.
		expect((await as(ann, () => service.update(ann, { id: ann, name: 'Ours' }))).name).toBe('Ours');
	});
});

describe('Ann after Bob’s household, and Bob after Ann’s', () => {
	/** Everything the one tries on the other's, by its id, its slug or its external id, and what each is answered. */
	const tried = (theirs: string, slug: string): Array<[string, () => Promise<unknown>]> => [
		['list', async () => (await service.list()).map((row) => row.id)],
		['get', () => service.findById(theirs)],
		['update', () => service.update(theirs, { name: 'Taken' })],
		['delete', () => service.delete(theirs)],
		['restore', () => repo.restore(theirs)],
		['upsert', () => service.upsertByNaturalKey({ slug, name: 'Taken' })],
		['sync', () => repo.integrationUpsertOne({ externalId: slug === 'anns' ? 'x-ann' : 'x-bob', name: 'Taken' }, 'crm')],
	];
	const answers = (mine: string, theirs: string, slug: string) =>
		as(mine, async () => {
			const got: Array<[string, string]> = [];
			for (const [name, run] of tried(theirs, slug)) {
				const answer = await outcome(run());
				const said = answer instanceof Error ? `${answer.constructor.name}: ${answer.message}` : JSON.stringify(answer);
				got.push([name, said.replaceAll(mine, '<mine>').replaceAll(theirs, '<theirs>')]);
			}
			return got;
		});

	test.each([
		['as they are', async () => {}],
		// `restore` has a deleted row to find.
		['both deleted', async () => void (await db.update(households).set({ deletedAt: new Date() }))],
	])('are answered alike, and change nothing: %s', async (_which, prepare) => {
		await prepare();
		const before = await everyone();
		const anns = await answers(ann, bob, 'bobs');
		expect(await answers(bob, ann, 'anns')).toEqual(anns);
		expect(anns).toEqual([
			['list', before[0]!.deletedAt === null ? '["<mine>"]' : '[]'],
			['get', 'null'],
			['update', 'NotFoundError: Household <theirs> not found'],
			['delete', 'NotFoundError: Household <theirs> not found'],
			['restore', 'null'],
			['upsert', expect.stringMatching(/^OutOfScopeWriteError: /)],
			['sync', expect.stringMatching(/^OutOfScopeWriteError: /)],
		]);
		expect(await everyone()).toEqual(before);
	});
});

describe('an upsert', () => {
	test('inserts a new household, and updates the caller’s own', async () => {
		await as(ann, async () => {
			const made = await service.upsertByNaturalKey({ slug: 'cabin', name: 'Cabin' });
			expect(made.created).toBe(true);
			// It is a tenant of its own, so she reads it once a request names it.
			expect(await service.findById(made.row.id)).toBeNull();
			expect(await as(made.row.id, () => service.findById(made.row.id))).toMatchObject({ name: 'Cabin' });
			expect(await service.upsertByNaturalKey({ slug: 'anns', name: 'Ours' })).toMatchObject({ created: false, row: { id: ann, name: 'Ours' } });
		});
	});

	test("refuses another household's by name, alone and in a batch, and writes nothing", async () => {
		const before = await everyone();
		await as(ann, async () => {
			await expect(service.upsertByNaturalKey({ slug: 'bobs', name: 'Taken' })).rejects.toBeInstanceOf(OutOfScopeWriteError);
			await expect(repo.upsertMany([{ slug: 'cabin', name: 'Cabin' }, { slug: 'bobs', name: 'Taken' }])).rejects.toBeInstanceOf(OutOfScopeWriteError);
			await expect(repo.integrationUpsertOne({ externalId: 'x-bob', name: 'Taken' }, 'crm')).rejects.toBeInstanceOf(OutOfScopeWriteError);
			expect(await outcome(service.upsertByNaturalKey({ slug: 'bobs', name: 'Taken' }))).toMatchObject({ message: expect.stringContaining('household') });
			// Naming his id beside a slug of her own moves nothing onto it.
			await outcome(service.upsertByNaturalKey({ id: bob, slug: 'free', name: 'Taken' }));
		});
		expect(await everyone()).toEqual(before);
	});

	test("a sync writes the caller's own by its external id, and deletes no other's", async () => {
		await as(ann, async () => {
			expect(await repo.integrationUpsertOne({ externalId: 'x-ann', name: 'Ours' }, 'crm')).toMatchObject({ id: ann, name: 'Ours' });
			await repo.softDeleteByExternalId('x-bob', 'crm');
		});
		expect((await bobs()).deletedAt).toBeNull();
	});

	test('with no tenant named it is refused before anything is sent, a new household too', async () => {
		const before = await everyone();
		for (const slug of ['bobs', 'cabin']) {
			await expect(as(undefined, () => service.upsertByNaturalKey({ slug, name: 'Taken' }))).rejects.toBeInstanceOf(MissingTenantIdError);
		}
		expect(await everyone()).toEqual(before);
	});
});

describe('who reads and writes what', () => {
	const every: Array<[string, () => Promise<unknown>]> = [
		['list', () => repo.list()],
		['count', () => repo.count()],
		['findById', () => repo.findById(bob)],
		['findByIds', () => repo.findByIds([ann, bob])],
		['exists', () => repo.exists(bob)],
		['update', () => repo.update(bob, { name: 'Taken' })],
		['delete', () => repo.delete(bob)],
		['restore', () => repo.restore(bob)],
	];

	test('a requester who names no household is refused, a person, the app itself and nobody alike', async () => {
		const before = await everyone();
		for (const requester of [{ userId: 'someone', grants: EVERY_GRANT }, systemActor(undefined), NOBODY]) {
			for (const [name, run] of every) {
				expect([name, await outcome(withRequester(requester, run))]).toEqual([name, expect.any(MissingTenantIdError)]);
			}
		}
		for (const [name, run] of every) expect([name, await outcome(withNoRequester(run))]).toEqual([name, expect.any(Error)]);
		expect(await everyone()).toEqual(before);
	});

	test('nobody signed in is refused by the service, a create too', async () => {
		for (const run of [() => service.list(), () => service.findById(bob), () => service.create({ name: 'X' }), () => service.delete(bob)]) {
			expect(await outcome(withRequester(NOBODY, async () => run()))).toMatchObject({ status: 401 });
		}
		expect(await everyone()).toHaveLength(2);
	});

	test('`tenantId: null` is no household: nothing is read, nothing changed', async () => {
		const before = await everyone();
		await as(null, async () => {
			expect(await Promise.all(every.map(([, run]) => run()))).toEqual([[], 0, null, [], false, null, null, null]);
			await expect(service.upsertByNaturalKey({ slug: 'bobs', name: 'Taken' })).rejects.toBeInstanceOf(OutOfScopeWriteError);
		});
		expect(await everyone()).toEqual(before);
	});

	test('the app itself, for one household, has that one', async () => {
		await withRequester(systemActor(bob), async () => {
			expect((await repo.list()).map((row) => row.id)).toEqual([bob]);
			expect(await repo.findById(ann)).toBeNull();
		});
	});

	test('inside `withAllTenants` all are read, and none is changed by its id', async () => {
		const before = await everyone();
		await as(ann, () =>
			withAllTenants(async () => {
				expect((await repo.list({ sort: [{ column: 'name', direction: 'asc' }] })).map((row) => row.id)).toEqual([ann, bob]);
				expect((await repo.findById(bob))?.id).toBe(bob);
				for (const id of [ann, bob]) {
					for (const run of [() => repo.update(id, { name: 'X' }), () => repo.delete(id), () => repo.restore(id), () => repo.findForWrite(id, {})]) {
						expect(await outcome(run())).toBeInstanceOf(CrossTenantWriteError);
					}
				}
				await expect(repo.softDeleteByExternalId('x-bob', 'crm')).rejects.toBeInstanceOf(CrossTenantWriteError);
			}),
		);
		expect(await everyone()).toEqual(before);
	});
});

describe('inside `withAllTenants`', () => {
	test("an upsert by a unique key updates another household's row, records it there, and touches no other", async () => {
		await as(ann, () =>
			withAllTenants(async () => {
				expect(await service.upsertByNaturalKey({ slug: 'bobs', name: 'Moved' })).toMatchObject({ created: false, row: { id: bob, name: 'Moved' } });
				expect(await repo.upsertMany([{ slug: 'bobs', motto: 'theirs', name: 'Moved' }])).toMatchObject([{ created: false, row: { id: bob, motto: 'theirs' } }]);
				expect(await repo.integrationUpsertOne({ externalId: 'x-bob', name: 'Synced' }, 'crm')).toMatchObject({ id: bob, name: 'Synced' });
			}),
		);
		expect(await everyone()).toMatchObject([{ id: ann, name: 'Home of Ann', motto: null }, { id: bob, name: 'Synced', motto: 'theirs' }]);
		const updated = bus.publishedEvents.filter((e) => e.type === 'household.updated');
		expect(updated.map((e) => [e.aggregateId, e.metadata?.tenantId])).toEqual([[bob, bob]]);
	});
});

describe("a live feed's rule", () => {
	test('holds the rows the repository lists, for each of them, a deleted household and what is in it left out', async () => {
		const kept = { userTracking: false, ownerScope: { table: households, key: 'householdId', scope: HOUSEHOLDS_SCOPE } } as const;
		const feeds = [
			[HOUSEHOLDS_SCOPE, repo],
			[tableScope(rooms, { ...kept, softDelete: false, tenantScoped: true, tenantColumn: 'householdId' }), new RoomRepository(db as never)],
			[tableScope(notices, { ...kept, softDelete: false, tenantScoped: false }), new NoticeRepository(db as never)],
		] as const;
		for (const table of [rooms, notices]) await db.insert(table).values([{ householdId: ann, name: 'Hall' }, { householdId: bob, name: 'Attic' }]);
		const held = async (tenantId: string, [scope, from]: (typeof feeds)[number]) => {
			const { table, where, params } = feedRule(scope as never, { userId: 'someone', tenantId }, 'feed');
			const rows = (await pool.query(`select id from ${table} where ${where}`, Object.values(params))).rows as Array<{ id: string }>;
			const listed = (await as<Array<{ id: string }>>(tenantId, () => from.list())).map((row) => row.id);
			expect(rows.map((row) => row.id)).toEqual(listed);
			return rows.length;
		};
		for (const feed of feeds) expect([await held(ann, feed), await held(bob, feed), await held(NO_ROW, feed)]).toEqual([1, 1, 0]);
		await as(bob, () => service.delete(bob));
		for (const feed of feeds) expect([await held(ann, feed), await held(bob, feed)]).toEqual([1, 0]);
	});
});

describe('a create', () => {
	const events = () => bus.publishedEvents.map((e) => [e.type, e.aggregateId, e.metadata?.tenantId]);

	test('stamps nothing and answers with the row, with a household named, with none, and across them all', async () => {
		const made = [
			await as(ann, () => service.create({ name: 'Cabin' })),
			await as(undefined, () => service.create({ name: 'Boat' })),
			await as(null, () => service.create({ name: 'Tent' })),
			await as(ann, () => withAllTenants(() => service.create({ name: 'Van' }))),
		];
		expect(made.map((row) => row.name)).toEqual(['Cabin', 'Boat', 'Tent', 'Van']);
		expect(new Set([ann, bob, ...made.map((row) => row.id)]).size).toBe(6);
		// Each event is in the household it made, and in nobody else's.
		expect(events()).toEqual(made.map((row) => ['household.created', row.id, row.id]));
	});

	test('by a script with nobody signed in, its event is in the new household too', async () => {
		const row = await withNoRequester(() => service['createRow']({ name: 'Shed' }));
		expect(events()).toEqual([['household.created', row.id, row.id]]);
	});

	test('every other write is recorded in the household it wrote', async () => {
		const cabin = await as(ann, async () => {
			await service.update(ann, { motto: 'ours' });
			await service.upsertByNaturalKey({ slug: 'anns', name: 'Ours' });
			const { row } = await service.upsertByNaturalKey({ slug: 'cabin', name: 'Cabin' });
			await service.delete(ann);
			return row.id;
		});
		expect(events().filter(([type]) => ['household.created', 'household.updated', 'household.deleted'].includes(type as string))).toEqual([
			['household.updated', ann, ann],
			['household.updated', ann, ann],
			['household.created', cabin, cabin],
			['household.deleted', ann, ann],
		]);
		expect(events().every(([, id, tenant]) => id === tenant)).toBe(true);
	});
});

describe('what is in a household', () => {
	test.each([
		['`tenant_scoped`', () => new RoomRepository(db as never), rooms],
		['with no word about tenants', () => new NoticeRepository(db as never), notices],
	] as const)('a part %s is read and written with its household alone', async (_which, make, table) => {
		const parts = make() as unknown as RoomRepository;
		const [his] = await db.insert(table as typeof rooms).values({ householdId: bob, name: 'Attic' }).returning();
		await as(ann, async () => {
			const mine = await parts.create({ householdId: ann, name: 'Hall' });
			expect((await parts.list()).map((row) => row.id)).toEqual([mine.id]);
			expect(await parts.findById(his!.id)).toBeNull();
			expect(await parts.update(his!.id, { name: 'Taken' })).toBeNull();
			expect(await parts.delete(his!.id)).toBeNull();
			expect((await parts.update(mine.id, { name: 'Porch' }))?.name).toBe('Porch');
			// Not under his: refused, and by the answer an id that names no household gets.
			for (const householdId of [bob, NO_ROW]) {
				expect(await outcome(parts.create({ householdId, name: 'Cellar' }))).toBeInstanceOf(_which === '`tenant_scoped`' ? CrossTenantWriteError : MissingReferenceError);
				expect(await outcome(parts.update(mine.id, { householdId }))).toBeInstanceOf(_which === '`tenant_scoped`' ? CrossTenantWriteError : MissingReferenceError);
			}
			expect(await parts.delete(mine.id)).not.toBeNull();
		});
		expect(await db.select().from(table)).toEqual([his!]);
		// It goes with its household, and comes back with it.
		await as(bob, async () => {
			await service.delete(bob);
			expect(await parts.list()).toEqual([]);
			await repo.restore(bob);
			expect(await parts.list()).toHaveLength(1);
		});
	});

	test("a part's upsert goes under the caller's household", async () => {
		const parts = new RoomRepository(db as never);
		await db.insert(rooms).values({ householdId: bob, name: 'Attic' });
		await as(ann, async () => {
			expect((await parts.upsertByName({ householdId: ann, name: 'Attic' })).created).toBe(true);
			expect((await parts.upsertByName({ householdId: ann, name: 'Attic' })).created).toBe(false);
			await expect(parts.upsertByName({ householdId: bob, name: 'Attic' })).rejects.toBeInstanceOf(CrossTenantWriteError);
		});
		expect(await db.select().from(rooms)).toHaveLength(2);
	});

	test('a version of it, and a part of that version, are read and written with it alone', async () => {
		const versions = new HouseRulesRepository(db as never);
		const parts = new RuleRepository(db as never);
		const his = await as(bob, async () => {
			const draft = await versions.create({ householdId: bob, label: 'his' });
			return { draft, rule: await parts.create({ householdId: bob, houseRulesId: draft.id, name: 'No shoes' }) };
		});
		await as(ann, async () => {
			const draft = await versions.create({ householdId: ann });
			const rule = await parts.create({ houseRulesId: draft.id, name: 'Quiet at ten' });
			expect((await versions.list()).map((row) => row.id)).toEqual([draft.id]);
			expect((await parts.list()).map((row) => row.id)).toEqual([rule.id]);
			expect(await versions.findById(his.draft.id)).toBeNull();
			expect(await versions.update(his.draft.id, { label: 'taken' })).toBeNull();
			expect(await versions.delete(his.draft.id)).toBeNull();
			expect(await parts.update(his.rule.id, { name: 'Taken' })).toBeNull();
			expect(await parts.delete(his.rule.id)).toBeNull();
			await expect(versions.publish(his.draft.id)).rejects.toThrow('not found');
			for (const houseRulesId of [his.draft.id, NO_ROW]) {
				await expect(parts.create({ houseRulesId, name: 'Mine now' })).rejects.toBeInstanceOf(MissingReferenceError);
			}
			// Hers goes through its whole life.
			expect((await parts.update(rule.id, { name: 'Quiet at nine' }))?.name).toBe('Quiet at nine');
			expect((await versions.publish(draft.id)).version.number).toBe(1);
			await expect(parts.update(rule.id, { name: 'Late' })).rejects.toThrow('frozen');
			const next = await versions.draftFrom(draft.id);
			expect(await parts.count((t) => eq(t.houseRulesId, next.id))).toBe(1);
		});
		expect(await db.select().from(houseRules).where(eq(houseRules.householdId, bob))).toEqual([his.draft]);
		expect(await db.select().from(rules).where(eq(rules.householdId, bob))).toEqual([his.rule]);
	});

	test('a version that says nothing about tenants, the same', async () => {
		const versions = new OpenHouseRulesRepository(db as never);
		const his = await as(bob, () => versions.create({ householdId: bob }));
		await as(ann, async () => {
			const mine = await versions.create({ householdId: ann });
			expect((await versions.list()).map((row) => row.id)).toEqual([mine.id]);
			expect(await versions.update(his.id, { label: 'taken' })).toBeNull();
			// Before the unique on "one draft" is asked, which would say that he has one.
			for (const householdId of [bob, NO_ROW]) await expect(versions.create({ householdId })).rejects.toBeInstanceOf(MissingReferenceError);
		});
		expect(await db.select().from(houseRules).where(eq(houseRules.householdId, bob))).toEqual([his]);
	});

	test("a `db.query` by hand reads the caller's alone, and so does a `with` from another row", async () => {
		const relations = defineRelations({ households, invoices }, (r) => ({
			invoices: { payer: r.one.households({ from: r.invoices.payerHouseholdId, to: r.households.id, where: { RAW: (t) => hopScope(t, HOUSEHOLDS_SCOPE, 'invoices.payer') } }) },
		}));
		const client = scopedClient(drizzle({ client: pool, relations }), { households: HOUSEHOLDS_SCOPE, invoices: INVOICES_SCOPE });
		await db.insert(invoices).values([
			{ householdId: ann, name: 'Rent', payerHouseholdId: ann },
			{ householdId: ann, name: 'Water', payerHouseholdId: bob },
		]);
		await as(ann, async () => {
			expect((await client.query.households.findMany()).map((row) => row.id)).toEqual([ann]);
			const read = await client.query.invoices.findMany({ with: { payer: true }, orderBy: { name: 'asc' } });
			expect(read.map(({ name, payer }) => [name, payer?.id ?? null])).toEqual([['Rent', ann], ['Water', null]]);
		});
	});

	test('a kind of household, which has its id, is read and written as it is', async () => {
		const kinds = new HomeRepository(db as never);
		await db.insert(homes).values({ id: bob, floors: 2 });
		await as(ann, async () => {
			expect((await kinds.create({ id: ann, floors: 1 })).id).toBe(ann);
			expect((await kinds.list()).map((row) => row.id)).toEqual([ann]);
			expect(await kinds.findById(bob)).toBeNull();
			expect(await kinds.update(bob, { floors: 9 })).toBeNull();
			expect(await kinds.delete(bob)).toBeNull();
			expect((await kinds.update(ann, { floors: 3 }))?.floors).toBe(3);
		});
		expect(await db.select().from(homes).where(eq(homes.id, bob))).toEqual([{ id: bob, floors: 2 }]);
	});

	test.each([
		['a part of it', () => new RoomRepository(db as never), rooms],
		['a row that names it', () => new InvoiceRepository(db as never), invoices],
	] as const)('%s is not made in a deleted household by somebody whose session still names it (REF-2)', async (_which, make, table) => {
		const parts = make() as unknown as { create(input: object): Promise<unknown> };
		// The tenant column is stamped, not sent.
		await as(ann, () => parts.create({ name: 'Before' }));
		await as(ann, () => service.delete(ann));
		const said = await as(ann, () => outcome(parts.create({ name: 'After' })));
		expect(said).toBeInstanceOf(MissingReferenceError);
		expect((said as Error).message).toBe(`Key (household_id)=(${ann}) is not present in table "households".`);
		expect(await db.select().from(table)).toHaveLength(1);
	});

	test("a sync names a household by its external id: the caller's own, any inside `withAllTenants`, another's never", async () => {
		const bills = new InvoiceRepository(db as never);
		await as(ann, async () => {
			expect(await bills.integrationUpsertOne({ externalId: 'i1', name: 'Rent', householdId: ann, payerExternalId: 'x-ann' }, 'crm')).toBeDefined();
			expect(await bills.list()).toMatchObject([{ householdId: ann, payerHouseholdId: ann }]);
			await bills.integrationUpsertOne({ externalId: 'i2', name: 'Heat', householdId: ann, payerExternalId: 'x-bob' }, 'crm');
			expect(await bills.list({ where: (t) => eq(t.externalId, 'i2') })).toMatchObject([{ payerHouseholdId: null }]);
			await withAllTenants(async () => {
				await bills.integrationUpsertOne({ externalId: 'i3', name: 'Water', householdId: bob, payerExternalId: 'x-bob' }, 'crm');
				expect(await bills.list({ where: (t) => eq(t.externalId, 'i3') })).toMatchObject([{ householdId: bob, payerHouseholdId: bob }]);
			});
		});
	});
});
