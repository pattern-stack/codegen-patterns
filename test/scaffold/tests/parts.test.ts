/**
 * PART-1 (ADR-048 §2) — `part_of` against real Postgres.
 *
 * The graph under test is `test/scaffold/entities/work-order{,-line}-scaffold.yaml`: a tenant-scoped owner and its
 * part. What the YAML says, the database and the generated repository must do:
 *
 *   P-1  the owner reads its parts through the inverse edge (`with: { lines: true }`), through the GENERATED repository
 *   P-2  another tenant's owner, and so its parts, do not come back (scope at the root)
 *   P-3  the database refuses a part whose tenant is not its owner's (the composite key the tenant pin emits)
 *   P-4  the database refuses a part with no owner (the key is NOT NULL)
 *   P-5  a hard delete of the owner deletes its parts (ON DELETE CASCADE, implied, never written)
 *
 * Inserts go through raw Drizzle where the point is what the DATABASE refuses, not what a write path refuses.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { eq } from 'drizzle-orm';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';
import type { work_orders as WorkOrders, work_order_lines as WorkOrderLines } from '../schema';

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let workOrders: typeof WorkOrders;
let workOrderLines: typeof WorkOrderLines;
let withRequester: typeof import('@shared/base-classes/tenant-context').withRequester;
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in relation-scope.test.ts).
let WorkOrderRepository: any;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	({ work_orders: workOrders, work_order_lines: workOrderLines } = await import('../schema'));
	({ withRequester } = await import('@shared/base-classes/tenant-context'));
	({ WorkOrderRepository } = await import('@gen/modules/work-orders/work-order.repository'));
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await closeDb();
});

function asA<T>(fn: () => Promise<T>): Promise<T> {
	return withRequester({ userId: null, organizationId: null, tenantId: TENANT_A }, fn);
}

/** The Postgres SQLSTATE somewhere in an error's `cause` chain (the driver error is wrapped by Drizzle). */
function sqlStateOf(err: unknown): string | undefined {
	for (let e: unknown = err; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
		const code = (e as { code?: unknown }).code;
		if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
	}
	return undefined;
}

async function refused(write: () => Promise<unknown>): Promise<string | undefined> {
	try {
		await write();
	} catch (err) {
		return sqlStateOf(err);
	}
	return 'not refused';
}

d('PART-1 — a part is stored as its own rows, read with its owner, pinned to its tenant, deleted with it', () => {
	test('P-1 — the owner reads its parts through the inverse edge, through the generated repository', async () => {
		const db = getTestDb();
		const [order] = await db.insert(workOrders).values({ title: 'Fit-out', tenantId: TENANT_A }).returning();
		await db.insert(workOrderLines).values([
			{ description: 'Paint', workOrderId: order!.id, tenantId: TENANT_A },
			{ description: 'Wire', workOrderId: order!.id, tenantId: TENANT_A },
		]);

		const repo = new WorkOrderRepository(db);
		const row = await asA(() => repo.findById(order!.id, { with: { lines: true } }));
		expect(row).not.toBeNull();
		expect(row.lines.map((l: { description: string }) => l.description).sort()).toEqual(['Paint', 'Wire']);
	});

	test("P-2 — another tenant's owner, and so its parts, do not come back", async () => {
		const db = getTestDb();
		// Tenant B's owner with its own part: tenant A cannot reach either.
		const [theirs] = await db.insert(workOrders).values({ title: 'Theirs', tenantId: TENANT_B }).returning();
		await db.insert(workOrderLines).values({ description: 'Hidden', workOrderId: theirs!.id, tenantId: TENANT_B });

		const repo = new WorkOrderRepository(db);
		const row = await asA(() => repo.findById(theirs!.id, { with: { lines: true } }));
		expect(row).toBeNull();
		// A tenant-B part under a tenant-A owner cannot be seeded at all: P-3's composite key refuses it, so the hop's
		// scope filter is a second guard the database's own key already makes unreachable.
	});

	test("P-3 — the database refuses a part whose tenant is not its owner's (the tenant pin)", async () => {
		const db = getTestDb();
		const [order] = await db.insert(workOrders).values({ title: 'Mine', tenantId: TENANT_A }).returning();
		const state = await refused(() =>
			db.insert(workOrderLines).values({ description: 'Smuggled', workOrderId: order!.id, tenantId: TENANT_B }),
		);
		// 23503 foreign_key_violation: (work_order_id, tenant_id) has no row in work_orders(id, tenant_id).
		expect(state).toBe('23503');
	});

	test('P-4 — the database refuses a part with no owner (the key is NOT NULL)', async () => {
		const db = getTestDb();
		const state = await refused(() =>
			db.insert(workOrderLines).values({ description: 'Orphan', tenantId: TENANT_A } as never),
		);
		expect(state).toBe('23502');
	});

	test('P-5 — a hard delete of the owner deletes its parts (ON DELETE CASCADE)', async () => {
		const db = getTestDb();
		const [order] = await db.insert(workOrders).values({ title: 'Short-lived', tenantId: TENANT_A }).returning();
		await db.insert(workOrderLines).values({ description: 'Gone too', workOrderId: order!.id, tenantId: TENANT_A });

		await db.delete(workOrders).where(eq(workOrders.id, order!.id));

		const left = await db.select().from(workOrderLines).where(eq(workOrderLines.workOrderId, order!.id));
		expect(left).toEqual([]);
	});
});
