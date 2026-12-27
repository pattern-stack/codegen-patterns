/**
 * SCOPE-1 (docs/specs/SCOPE-1.md, #844) — the scoped client, as ROWS.
 *
 * `getTestDb()` is wrapped by the line `project init` writes into an app's database file, over the manifest the CLI
 * just generated. Every read here is written by hand, the way app code writes one, with nothing in it about a tenant.
 *
 * The seed plants, for `regions` (tenant-scoped, soft-deleted, user-tracked) and for `work_orders` with its part
 * `work_order_lines`, one row the reader may see and one of each kind they may not. `beforeEach` first reads them all
 * through `unscopedClient`: without that, a seed that stopped planting them would leave every test here green.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { eq, or, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';
import type { regions as Regions } from '../schema';

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let regions: typeof Regions;
let workOrders: any;
let workOrderLines: any;
let inScope: any;
let context: typeof import('@shared/base-classes/tenant-context');
let client: typeof import('@shared/base-classes/scoped-client');
// Codegen output, imported once the CLI has run: no type to name at authoring time (as in relation-scope.test.ts).
let RegionRepository: any;
let WorkOrderLineRepository: any;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_A = '33333333-3333-4333-8333-333333333333';
const USER_OTHER = '44444444-4444-4444-8444-444444444444';

const asA = <T>(fn: () => Promise<T>): Promise<T> =>
	context.withRequester({ userId: USER_A, tenantId: TENANT_A }, fn);
const names = (rows: ReadonlyArray<{ name: string }>) => rows.map((r) => r.name).sort();
const raw = () => client.unscopedClient(getTestDb(), 'proves the rows a scope hides are there');

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	const schema = (await import('../schema')) as any;
	({ regions } = schema);
	workOrders = schema.work_orders;
	workOrderLines = schema.work_order_lines;
	context = await import('@shared/base-classes/tenant-context');
	client = await import('@shared/base-classes/scoped-client');
	({ inScope } = await import('@gen/generated/relations'));
	({ RegionRepository } = await import('@gen/modules/regions/region.repository'));
	({ WorkOrderLineRepository } = await import('@gen/modules/work-order-lines/work-order-line.repository'));
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
	const db = getTestDb();
	await db.insert(regions).values([
		{ name: 'mine', tenantId: TENANT_A, userId: USER_A },
		{ name: 'another tenant', tenantId: TENANT_B, userId: USER_A },
		{ name: 'no tenant', tenantId: null, userId: USER_A },
		{ name: 'deleted', tenantId: TENANT_A, userId: USER_A, deletedAt: new Date() },
		{ name: 'another user', tenantId: TENANT_A, userId: USER_OTHER },
	]);
	expect(names(await raw().query.regions.findMany())).toEqual([
		'another tenant',
		'another user',
		'deleted',
		'mine',
		'no tenant',
	]);
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await closeDb();
});

d('SCOPE-1 — a root read written by hand returns only the reader\'s rows', () => {
	test('with no where, and through findFirst', async () => {
		await asA(async () => {
			expect(names(await getTestDb().query.regions.findMany())).toEqual(['mine']);
			expect((await getTestDb().query.regions.findFirst({ where: { name: 'another tenant' } })) ?? null).toBeNull();
			expect((await getTestDb().query.regions.findFirst({ orderBy: { name: 'asc' } }))?.name).toBe('mine');
		});
	});

	test('its own where narrows, and naming another tenant finds nothing', async () => {
		await asA(async () => {
			const db = getTestDb();
			expect(names(await db.query.regions.findMany({ where: { name: { like: '%' } } }))).toEqual(['mine']);
			expect(await db.query.regions.findMany({ where: { name: 'nobody' } })).toEqual([]);
			expect(await db.query.regions.findMany({ where: { tenantId: TENANT_B } })).toEqual([]);
			expect(names(await db.query.regions.findMany({ where: { OR: [{ name: 'mine' }, { tenantId: TENANT_B }] } }))).toEqual([
				'mine',
			]);
			expect(names(await db.query.regions.findMany({ where: { RAW: (t, { sql }) => sql`1 = 1 or ${t.name} = 'x'` } }))).toEqual([
				'mine',
			]);
		});
	});

	test('a part is hidden while its owner is soft-deleted', async () => {
		const db = getTestDb();
		const [live, gone] = await db
			.insert(workOrders)
			.values([
				{ title: 'live', tenantId: TENANT_A },
				{ title: 'gone', tenantId: TENANT_A, deletedAt: new Date() },
			])
			.returning();
		await db.insert(workOrderLines).values([
			{ description: 'line of a live order', tenantId: TENANT_A, workOrderId: (live as any).id },
			{ description: 'line of a deleted order', tenantId: TENANT_A, workOrderId: (gone as any).id },
		]);
		const lines = (from: any) => from.query.work_order_lines.findMany();
		const described = (rows: any[]) => rows.map((r) => r.description).sort();
		await asA(async () => {
			expect(described(await lines(raw()))).toEqual(['line of a deleted order', 'line of a live order']);
			expect(described(await lines(db))).toEqual(['line of a live order']);
			// The generated repository, whose own EXISTS on the owner the client's stands in for.
			expect(described(await new WorkOrderLineRepository(db).list())).toEqual(['line of a live order']);
		});
	});
});

d('SCOPE-1 — inside a transaction, and one inside that', () => {
	test('reads are scoped at every depth and see the transaction\'s own writes', async () => {
		await asA(() =>
			getTestDb().transaction(async (tx) => {
				expect(names(await tx.query.regions.findMany())).toEqual(['mine']);
				await tx.insert(regions).values([
					{ name: 'mine, written here', tenantId: TENANT_A, userId: USER_A },
					{ name: 'theirs, written here', tenantId: TENANT_B, userId: USER_A },
				]);
				await tx
					.transaction(async (inner) => {
						await inner.insert(regions).values({ name: 'mine, rolled back', tenantId: TENANT_A, userId: USER_A });
						await inner.transaction(async (innermost) => {
							expect(names(await innermost.query.regions.findMany())).toEqual([
								'mine',
								'mine, rolled back',
								'mine, written here',
							]);
						});
						throw new Error('roll back the savepoint');
					})
					.catch(() => undefined);
				expect(names(await tx.query.regions.findMany())).toEqual(['mine', 'mine, written here']);

				// The way out stays inside this transaction: every tenant's rows, its uncommitted writes among them.
				const all = names(await client.unscopedClient(tx, 'a test of the way out').query.regions.findMany());
				expect(all).toContain('theirs, written here');
				expect(all).toContain('another tenant');
				expect(all).not.toContain('mine, rolled back');
			}),
		);
		// Committed through the wrapped handle.
		expect(names(await raw().query.regions.findMany())).toContain('mine, written here');
	});

	test('a transaction opened on the unscoped client is unscoped for what it is passed to', async () => {
		await asA(() =>
			raw().transaction(async (tx) => {
				expect(await tx.query.regions.findMany()).toHaveLength(5);
			}),
		);
	});
});

d('SCOPE-1 — the requester decides, as in a repository', () => {
	test('withTenantScope, and withAllTenants, which keeps the other guards', async () => {
		await asA(async () => {
			const read = () => getTestDb().query.regions.findMany();
			expect(names(await context.withTenantScope(TENANT_B, read))).toEqual(['another tenant']);
			expect(names(await context.withAllTenants(read))).toEqual(['another tenant', 'mine', 'no tenant']);
		});
	});

	test('a job on the null tenant reads the null-tenant rows, not every tenant\'s', async () => {
		// The requester `tenantRunScope` gives a run that has no tenant.
		const { tenantRunScope } = await import('@shared/subsystems/jobs/tenant-run-scope');
		const { testAccess } = await import('@shared/access/testing');
		const inRun = tenantRunScope(testAccess({ tenants: true }));
		const read = () => getTestDb().query.regions.findMany();
		expect(names(await inRun({ tenantId: null } as never, read))).toEqual(['no tenant']);
		// The job that means every tenant says so.
		const all = await inRun({ tenantId: null } as never, () => context.withAllTenants(read));
		expect(names(all as never)).toEqual(['another tenant', 'another user', 'mine', 'no tenant']);
	});

	test('no requester, or one with no tenant: throws, naming the read', async () => {
		const read = async () => await getTestDb().query.regions.findMany();
		await expect(read()).rejects.toThrow(/^db\.query\.regions: No requester context active/);
		await expect(context.withRequester({ userId: USER_A }, read)).rejects.toThrow(/^db\.query\.regions: no tenant/);
	});
});

d('SCOPE-1 — a generated repository on the scoped client', () => {
	test('returns the rows it returns on the unscoped one', async () => {
		await asA(async () => {
			const [scoped, own] = [new RegionRepository(getTestDb()), new RegionRepository(raw())];
			for (const repo of [scoped, own]) {
				expect(names(await repo.list())).toEqual(['mine']);
				expect(names(await repo.list({ where: (t: any) => eq(t.name, 'mine') }))).toEqual(['mine']);
				expect(await repo.list({ where: (t: any) => eq(t.name, 'another tenant') })).toEqual([]);
				expect(await repo.count()).toBe(1);
			}
			const [mine] = await scoped.list();
			expect((await scoped.findById(mine.id))?.name).toBe('mine');
		});
	});

	test('or(x, the repository\'s scope) returns every row in scope', async () => {
		class WithDrafts extends RegionRepository {
			namedOrInScope(name: string) {
				const self = this as any;
				return self.db.query.regions.findMany({
					where: {
						RAW: (t: PgTable & Record<string, never>): SQL =>
							or(eq(t.name, name), self.scopeAndOn(t, undefined, { softDelete: true }))!,
					},
				});
			}
		}
		await asA(async () => {
			// 'nobody' matches no row, so every row returned came from the scope's side of the OR.
			expect(names(await new WithDrafts(getTestDb()).namedOrInScope('nobody'))).toEqual(['mine']);
			// On the unscoped client the same filter is all there is, and a matching name gets in.
			expect(names(await new WithDrafts(raw()).namedOrInScope('another tenant'))).toEqual(['another tenant', 'mine']);
			expect(names(await new WithDrafts(getTestDb()).namedOrInScope('another tenant'))).toEqual(['mine']);
		});
	});
});

d('SCOPE-1 — inScope, for the builder', () => {
	test('scopes a root in where, and a joined alias in on', async () => {
		const { alias } = await import('drizzle-orm/pg-core');
		const db = getTestDb();
		const [theirs] = await raw().query.regions.findMany({ where: { name: 'another tenant' } });
		await db.update(regions).set({ parentRegionId: theirs!.id }).where(eq(regions.name, 'mine'));
		await asA(async () => {
			const parent = alias(regions, 'parent');
			const rows = await db
				.select({ name: regions.name, parent: parent.name })
				.from(regions)
				.leftJoin(parent, or(eq(parent.id, regions.parentRegionId)))
				.where(inScope.regions(regions, 'Report'));
			// The root is scoped; the join, left without its own scope, shows the other tenant's name.
			expect(rows).toEqual([{ name: 'mine', parent: 'another tenant' }]);

			const { and } = await import('drizzle-orm');
			const scoped = await db
				.select({ name: regions.name, parent: parent.name })
				.from(regions)
				.leftJoin(parent, and(eq(parent.id, regions.parentRegionId), inScope.regions(parent, 'Report')))
				.where(inScope.regions(regions, 'Report'));
			expect(scoped).toEqual([{ name: 'mine', parent: null }]);
		});
	});
});
