/**
 * SHAPES-1 (ADR-048 §3) — shapes against real Postgres, through the GENERATED use cases and repository.
 *
 * The graph: `work_order` (tenant-scoped) owns `work_order_line` (its part, PART-1), refers to `work_site` (tenant-scoped,
 * `shapes.reference: [name]`) and to `vendor` (`api: false`), and declares `shapes.summary: [title, work_site_id]`.
 *
 *   SH-1  find-by-id's default is `detailed`: the parts in full, each referred entity as its reference (the work site
 *         as `{ id, name }`, never its address), in ONE statement
 *   SH-2  list's default is `summary`: the declared columns (plus `createdAt`, the paging key: work_order has
 *         timestamps) and the references, no parts
 *   SH-3  a reference is scoped like any hop: another tenant's work site does not come back through it
 *   SH-4  the GENERATED controller's GET /:id leaves out the hop to the `api: false` vendor, on the order and inside
 *         each line (the part's own hop); the internal `detailed` keeps both
 *
 * The use cases are constructed over the generated service, built over the generated repository: since LAYER-2 the
 * defaults are the service's API reads' (`get`, `page`), and the use cases call them in one line.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';
import type {
	work_orders as WorkOrders,
	work_order_lines as WorkOrderLines,
	work_sites as WorkSites,
	vendors as Vendors,
} from '../schema';

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let workOrders: typeof WorkOrders;
let workOrderLines: typeof WorkOrderLines;
let workSites: typeof WorkSites;
let vendors: typeof Vendors;
let withRequester: typeof import('@shared/base-classes/tenant-context').withRequester;
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in parts.test.ts).
let WorkOrderRepository: any;
let WorkOrderShapes: any;
let WorkOrderService: any;
let FindWorkOrderByIdUseCase: any;
let ListWorkOrdersUseCase: any;
let WorkOrderController: any;
let countingDb: any;
let endCountingPool: () => Promise<void>;
let statementCount = 0;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	({ work_orders: workOrders, work_order_lines: workOrderLines, work_sites: workSites, vendors } = await import('../schema'));
	({ withRequester } = await import('@shared/base-classes/tenant-context'));
	({ WorkOrderRepository } = await import('@gen/modules/work-orders/work-order.repository'));
	({ WorkOrderShapes } = await import('@gen/modules/work-orders/work-order.shapes'));
	({ WorkOrderService } = await import('@gen/modules/work-orders/work-order.service'));
	({ FindWorkOrderByIdUseCase } = await import('@gen/modules/work-orders/use-cases/find-work-order-by-id.use-case'));
	({ ListWorkOrdersUseCase } = await import('@gen/modules/work-orders/use-cases/list-work-orders.use-case'));
	({ WorkOrderController } = await import('@gen/modules/work-orders/work-order.controller'));
	// A client that counts the statements it is handed (as inheritance-reads.test.ts does).
	const { Pool } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const { relations } = await import('@gen/generated/relations');
	const { scaffoldDatabaseUrl } = await import('../harness-env');
	const pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
	const query = pool.query.bind(pool) as (...args: unknown[]) => unknown;
	(pool as any).query = (...args: unknown[]) => {
		statementCount++;
		return query(...args);
	};
	countingDb = drizzle({ client: pool, relations });
	endCountingPool = () => pool.end();
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await endCountingPool();
	await closeDb();
});

function asA<T>(fn: () => Promise<T>): Promise<T> {
	return withRequester({ userId: null, organizationId: null, tenantId: TENANT_A }, fn);
}

/** The service surface the read use cases call, forwarded to the generated repository. */
/** The generated service over a repository: it takes only its own (LAYER-1). */
function serviceOver(repo: any) {
	return new WorkOrderService(repo);
}

async function seed() {
	const db = getTestDb();
	const [site] = await db
		.insert(workSites)
		.values({ name: 'North yard', address: '1 Quay St', tenantId: TENANT_A })
		.returning();
	const [vendor] = await db.insert(vendors).values({ name: 'Acme' }).returning();
	const [order] = await db
		.insert(workOrders)
		.values({ title: 'Fit-out', tenantId: TENANT_A, workSiteId: site!.id, vendorId: vendor!.id })
		.returning();
	await db.insert(workOrderLines).values([
		{ description: 'Paint', workOrderId: order!.id, tenantId: TENANT_A, vendorId: vendor!.id },
		{ description: 'Wire', workOrderId: order!.id, tenantId: TENANT_A, vendorId: vendor!.id },
	]);
	return { site: site!, vendor: vendor!, order: order! };
}

d('SHAPES-1 — a read comes back in its shape, in one statement, every hop scoped', () => {
	test('SH-1 — find-by-id defaults to detailed: parts in full, references as declared, one statement', async () => {
		const { site, vendor, order } = await seed();
		const useCase = new FindWorkOrderByIdUseCase(serviceOver(new WorkOrderRepository(countingDb)));

		statementCount = 0;
		const row = await asA(() => useCase.execute(order.id));
		expect(statementCount).toBe(1);

		expect(row.title).toBe('Fit-out');
		expect(row.workSite).toEqual({ id: site.id, name: 'North yard' });
		expect(row.vendor).toEqual({ id: vendor.id });
		expect(row.lines.map((l: { description: string }) => l.description).sort()).toEqual(['Paint', 'Wire']);
		// A part is read in full, and without its edge back to the owner (which is the row it sits in).
		expect(row.lines[0]).toHaveProperty('workOrderId', order.id);
		expect(row.lines[0]).not.toHaveProperty('workOrder');
	});

	test('SH-2 — list defaults to summary: the declared columns and the references, no parts', async () => {
		const { site, order } = await seed();
		const useCase = new ListWorkOrdersUseCase(serviceOver(new WorkOrderRepository(getTestDb())));

		const page = await asA(() => useCase.execute());
		expect(page.items).toHaveLength(1);
		const [item] = page.items;
		expect(Object.keys(item).sort()).toEqual(['createdAt', 'id', 'title', 'vendor', 'workSite', 'workSiteId']);
		expect(item).toMatchObject({ id: order.id, title: 'Fit-out', workSite: { id: site.id, name: 'North yard' } });
	});

	test("SH-3 — another tenant's work site does not come back through the reference", async () => {
		const db = getTestDb();
		const [theirs] = await db.insert(workSites).values({ name: 'Their yard', tenantId: TENANT_B }).returning();
		const [order] = await db
			.insert(workOrders)
			.values({ title: 'Mine', tenantId: TENANT_A, workSiteId: theirs!.id })
			.returning();
		const useCase = new FindWorkOrderByIdUseCase(serviceOver(new WorkOrderRepository(db)));

		const row = await asA(() => useCase.execute(order!.id));
		expect(row.workSite).toBeNull();
	});

	test('SH-4 — GET /:id leaves out the api: false vendor, on the order and inside each line; internal reads keep it', async () => {
		const { vendor, order } = await seed();
		const repo = new WorkOrderRepository(getTestDb());

		const internal = await asA(() => repo.findById(order.id, WorkOrderShapes.detailed));
		expect(internal.vendor).toEqual({ id: vendor.id });
		expect(internal.lines[0].vendor).toEqual({ id: vendor.id });

		// The generated controller, over the generated use case: what the route returns with no `?include=`.
		const controller = new WorkOrderController(
			new FindWorkOrderByIdUseCase(serviceOver(repo)),
			new ListWorkOrdersUseCase(serviceOver(repo)),
			{} as never,
			{} as never,
			{} as never,
		);
		const body = await asA(() => controller.getById(order.id, undefined));
		expect(body).not.toHaveProperty('vendor');
		expect(body.workSite).toMatchObject({ name: 'North yard' });
		expect(body.lines).toHaveLength(2);
		for (const l of body.lines) expect(l).not.toHaveProperty('vendor');

		const page = await asA(() => controller.getAll({}, undefined));
		expect(page.items[0]).not.toHaveProperty('vendor');
	});
});
