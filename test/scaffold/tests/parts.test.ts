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
 * PART-2 — a part is in scope exactly when its owner is (`ownerScope`). `work_order` has `soft_delete`, and
 * `work_order_line_note` is a part of the line (a chain):
 *
 *   P-6  a soft-deleted owner hides its parts from the part's own generated reads (findById, list, count), and its
 *        parts' parts too; a restore brings them all back
 *   P-7  a hop INTO a part drops it while its owner is soft-deleted (the manifest's hop scope, on a hand-written
 *        `db.query.*` whose root is not scoped)
 *   P-8  a by-id write of such a part matches nothing, update and delete: the rows a write matches are the rows a
 *        read returns (LAYER-3)
 *   P-9  findByIds and a declarative finder (`queries:`) drop such a part too
 *   P-10 a third entity's include into the part reads it back as null (`inspection.workOrderLine`)
 *   P-11 the owner's own detailed read nests its parts' parts (lines → notes), each hop with its EXISTS
 *   P-12 a user_tracking owner hides its parts from another user, and a family child of a part (`checklist_photo`
 *        under `checklist_item`) follows its base's owner: soft delete and user axis alike
 *   P-13 a family child moved to an owner its caller can't see, a deleted one included, is refused, and neither table is
 *        written (LAYER-3, USER-1)
 *   P-14 so is a part; and a part whose own owner is deleted is not found, whatever the update names
 *
 * Inserts go through raw Drizzle where the point is what the DATABASE refuses, not what a write path refuses.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { eq } from 'drizzle-orm';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';
import type {
	work_orders as WorkOrders,
	work_order_lines as WorkOrderLines,
	work_order_line_notes as WorkOrderLineNotes,
	inspections as Inspections,
	vendors as Vendors,
	checklists as Checklists,
	checklist_items as ChecklistItems,
	checklist_photos as ChecklistPhotos,
} from '../schema';

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let workOrders: typeof WorkOrders;
let workOrderLines: typeof WorkOrderLines;
let workOrderLineNotes: typeof WorkOrderLineNotes;
let inspections: typeof Inspections;
let vendors: typeof Vendors;
let checklists: typeof Checklists;
let checklistItems: typeof ChecklistItems;
let checklistPhotos: typeof ChecklistPhotos;
let withRequester: typeof import('@shared/base-classes/tenant-context').withRequester;
let unscopedClient: typeof import('@shared/base-classes/scoped-client').unscopedClient;
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in relation-scope.test.ts).
let WorkOrderRepository: any;
let WorkOrderLineRepository: any;
let WorkOrderLineNoteRepository: any;
let InspectionRepository: any;
let ChecklistItemRepository: any;
let ChecklistPhotoRepository: any;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	({
		work_orders: workOrders,
		work_order_lines: workOrderLines,
		work_order_line_notes: workOrderLineNotes,
		inspections,
		vendors,
		checklists,
		checklist_items: checklistItems,
		checklist_photos: checklistPhotos,
	} = await import('../schema'));
	({ withRequester } = await import('@shared/base-classes/tenant-context'));
	({ unscopedClient } = await import('@shared/base-classes/scoped-client'));
	({ WorkOrderRepository } = await import('@gen/modules/work-orders/work-order.repository'));
	({ WorkOrderLineRepository } = await import('@gen/modules/work-order-lines/work-order-line.repository'));
	({ WorkOrderLineNoteRepository } = await import('@gen/modules/work-order-line-notes/work-order-line-note.repository'));
	({ InspectionRepository } = await import('@gen/modules/inspections/inspection.repository'));
	({ ChecklistItemRepository } = await import('@gen/modules/checklist-items/checklist-item.repository'));
	({ ChecklistPhotoRepository } = await import('@gen/modules/checklist-photos/checklist-photo.repository'));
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

d("PART-2 — a part is in scope exactly when its owner is", () => {
	/** A work order with one line and one note on it, all tenant A. */
	async function seed() {
		const db = getTestDb();
		const [order] = await db.insert(workOrders).values({ title: 'Refit', tenantId: TENANT_A }).returning();
		const [line] = await db
			.insert(workOrderLines)
			.values({ description: 'Paint', workOrderId: order!.id, tenantId: TENANT_A })
			.returning();
		const [note] = await db
			.insert(workOrderLineNotes)
			.values({ body: 'Two coats', workOrderLineId: line!.id, tenantId: TENANT_A })
			.returning();
		return { order: order!, line: line!, note: note! };
	}

	test("P-6 — a soft-deleted owner hides its parts, and its parts' parts, from every read; a restore brings them back", async () => {
		const db = getTestDb();
		const { order, line, note } = await seed();
		const lines = new WorkOrderLineRepository(db);
		const notes = new WorkOrderLineNoteRepository(db);
		const seen = () =>
			asA(async () => ({
				line: await lines.findById(line.id),
				lineList: await lines.list(),
				lineCount: await lines.count(),
				note: await notes.findById(note.id),
				noteCount: await notes.count(),
			}));

		const before = await seen();
		expect(before.line?.id).toBe(line.id);
		expect(before.note?.id).toBe(note.id);
		expect(before.lineCount).toBe(1);
		expect(before.noteCount).toBe(1);

		// The owner's soft delete, through its generated repository: an UPDATE, so no cascade fires.
		await asA(() => new WorkOrderRepository(db).delete(order.id));
		const [stored] = await db.select().from(workOrderLines).where(eq(workOrderLines.id, line.id));
		expect(stored?.id).toBe(line.id);

		const hidden = await seen();
		expect(hidden.line).toBeNull();
		expect(hidden.lineList).toHaveLength(0);
		expect(hidden.lineCount).toBe(0);
		// Two levels down: the note's line is live, its work order is not.
		expect(hidden.note).toBeNull();
		expect(hidden.noteCount).toBe(0);

		await asA(() => new WorkOrderRepository(db).restore(order.id));
		const restored = await seen();
		expect(restored.line?.id).toBe(line.id);
		expect(restored.note?.id).toBe(note.id);
		expect(restored.lineCount).toBe(1);
		expect(restored.noteCount).toBe(1);
	});

	test('P-7 — a hop into a part drops it while its owner is soft-deleted', async () => {
		const db = getTestDb();
		const { order, note } = await seed();
		// The root is unscoped, so only the HOP's scope (the manifest's) can drop the line.
		const raw = unscopedClient(db, 'shows what the hop drops, so the root must keep the note');
		const read = () =>
			asA(() => raw.query.work_order_line_notes.findFirst({ where: { id: note.id }, with: { workOrderLine: true } }));

		expect((await read())?.workOrderLine?.id).toBeDefined();
		await db.update(workOrders).set({ deletedAt: new Date() }).where(eq(workOrders.id, order.id));
		const after = await read();
		expect(after?.id).toBe(note.id);
		// Typed never-null (a part read through its repository always has its owner); this root skipped that scope.
		expect((after as { workOrderLine: unknown } | undefined)?.workOrderLine).toBeNull();
	});

	test('P-8 — a by-id write of a part of a soft-deleted owner matches nothing, until the owner is restored', async () => {
		const db = getTestDb();
		const { order, line } = await seed();
		const orders = new WorkOrderRepository(db);
		const lines = new WorkOrderLineRepository(db);
		await asA(() => orders.delete(order.id));

		// The rows a write matches are the rows a read returns (LAYER-3).
		expect(await asA(() => lines.update(line.id, { description: 'Primer' }))).toBeNull();
		expect(await asA(() => lines.delete(line.id))).toBeNull();
		const [kept] = await db.select().from(workOrderLines).where(eq(workOrderLines.id, line.id));
		expect(kept).toEqual(line);

		await asA(() => orders.restore(order.id));
		expect((await asA(() => lines.update(line.id, { description: 'Primer' })))?.description).toBe('Primer');
		// The line has no soft_delete of its own, so its delete is a hard delete (its note goes with it, by cascade).
		expect((await asA(() => lines.delete(line.id)))?.id).toBe(line.id);
		expect(await db.select().from(workOrderLines).where(eq(workOrderLines.id, line.id))).toEqual([]);
	});

	test('P-9 — findByIds and a declarative finder drop a part of a soft-deleted owner', async () => {
		const db = getTestDb();
		const [vendor] = await db.insert(vendors).values({ name: 'Acme' }).returning();
		const { order, line } = await seed();
		await db.update(workOrderLines).set({ vendorId: vendor!.id }).where(eq(workOrderLines.id, line.id));
		const lines = new WorkOrderLineRepository(db);
		const read = () =>
			asA(async () => ({
				byIds: await lines.findByIds([line.id]),
				byVendor: await lines.findByVendorId(vendor!.id),
			}));

		const before = await read();
		expect(before.byIds.map((r: { id: string }) => r.id)).toEqual([line.id]);
		expect(before.byVendor.map((r: { id: string }) => r.id)).toEqual([line.id]);

		await db.update(workOrders).set({ deletedAt: new Date() }).where(eq(workOrders.id, order.id));
		const after = await read();
		expect(after.byIds).toEqual([]);
		expect(after.byVendor).toEqual([]);
	});

	test("P-10 — a third entity's include into the part reads it back as null while its owner is soft-deleted", async () => {
		const db = getTestDb();
		const { order, line } = await seed();
		const [inspection] = await db
			.insert(inspections)
			.values({ outcome: 'Pass', workOrderLineId: line.id, tenantId: TENANT_A })
			.returning();
		const repo = new InspectionRepository(db);
		const read = () => asA(() => repo.findById(inspection!.id, { with: { workOrderLine: true } }));

		expect((await read())?.workOrderLine?.id).toBe(line.id);
		await db.update(workOrders).set({ deletedAt: new Date() }).where(eq(workOrders.id, order.id));
		const after = await read();
		// The inspection is not a part: it stays. Its reference to the line is optional, and reads null.
		expect(after?.id).toBe(inspection!.id);
		expect(after?.workOrderLine).toBeNull();
	});

	test("P-11 — the owner's detailed read nests its parts' parts (lines → notes)", async () => {
		const db = getTestDb();
		const { order, line, note } = await seed();
		const row = await asA(() =>
			new WorkOrderRepository(db).findById(order.id, { with: { lines: { with: { notes: true } } } }),
		);
		expect(row?.lines.map((l: { id: string }) => l.id)).toEqual([line.id]);
		expect(row?.lines[0].notes.map((n: { id: string }) => n.id)).toEqual([note.id]);
	});

	const U1 = '33333333-3333-4333-8333-333333333333';
	const U2 = '44444444-4444-4444-8444-444444444444';

	test("P-12 — a user_tracking owner hides its parts from another user, and a family child of a part follows its base's owner", async () => {
		const db = getTestDb();
		const [list] = await db.insert(checklists).values({ title: 'Handover', userId: U1 }).returning();
		const [item] = await db
			.insert(checklistItems)
			.values({ kind: 'photo', label: 'Meter', checklistId: list!.id })
			.returning();
		await db.insert(checklistPhotos).values({ id: item!.id, url: 'https://example.test/meter.jpg' });
		const items = new ChecklistItemRepository(db);
		const photos = new ChecklistPhotoRepository(db);
		const as = (userId: string) =>
			withRequester({ userId, organizationId: null }, async () => ({
				item: await items.findById(item!.id),
				photo: await photos.findById(item!.id),
			}));

		const mine = await as(U1);
		expect(mine.item?.id).toBe(item!.id);
		expect(mine.photo?.id).toBe(item!.id);
		// Another user cannot read the owner, so cannot read its part, or the part's family child.
		const theirs = await as(U2);
		expect(theirs.item).toBeNull();
		expect(theirs.photo).toBeNull();

		// The owner's soft delete reaches the child through its base, too (the review's case).
		await db.update(checklists).set({ deletedAt: new Date() }).where(eq(checklists.id, list!.id));
		const gone = await as(U1);
		expect(gone.item).toBeNull();
		expect(gone.photo).toBeNull();
	});

	const photoIn = async () => {
		const db = getTestDb();
		const [list] = await db.insert(checklists).values({ title: 'Inspection', userId: U1 }).returning();
		const [item] = await db.insert(checklistItems).values({ kind: 'photo', label: 'Meter', checklistId: list!.id }).returning();
		await db.insert(checklistPhotos).values({ id: item!.id, url: 'https://example.test/1.jpg' });
		// No events, so the transaction is the repository's own.
		const photos = new ChecklistPhotoRepository(db, new ChecklistItemRepository(db));
		const move = (checklistId: string) =>
			withRequester({ userId: U1, organizationId: null }, () =>
				photos.update(item!.id, { checklistId, url: 'https://example.test/2.jpg' }),
			);
		const stored = async () => ({
			item: (await db.select().from(checklistItems))[0]!.checklistId,
			photo: (await db.select().from(checklistPhotos))[0]!.url,
		});
		return { listId: list!.id, move, stored };
	};

	for (const [where, owner] of [
		["another user's list", { userId: U2 }],
		['a deleted list', { userId: U1, deletedAt: new Date() }],
	] as const) {
		test(`P-13 — a family child moved to ${where} is refused as an id that names no row is, and neither half is written`, async () => {
			const { listId, move, stored } = await photoIn();
			const [there] = await getTestDb().insert(checklists).values({ title: 'There', ...owner }).returning();
			const refused = (id: string) => move(id).then(() => 'moved', (err: Error) => err.message.replace(id, '<id>'));
			expect(await refused(there!.id)).toBe('Key (checklist_id)=(<id>) is not present in table "checklists".');
			expect(await refused(there!.id)).toBe(await refused('99999999-9999-4999-8999-999999999999'));
			expect(await stored()).toEqual({ item: listId, photo: 'https://example.test/1.jpg' });
		});
	}

	test('P-14 — a part moved under a deleted owner is refused too, and one that is already there is not found', async () => {
		const db = getTestDb();
		const { order, line } = await seed();
		const [gone] = await db.insert(workOrders).values({ title: 'Gone', tenantId: order.tenantId, deletedAt: new Date() }).returning();
		const lines = new WorkOrderLineRepository(db);
		const moveTo = (workOrderId: string) => asA(() => lines.update(line.id, { workOrderId, description: 'Moved' }));
		await expect(moveTo(gone!.id)).rejects.toThrow(/is not present in table "work_orders"/);
		// Writing it back under the live owner it has is an ordinary update.
		expect(await moveTo(order.id)).toMatchObject({ workOrderId: order.id, description: 'Moved' });

		// Its own owner deleted: the line isn't there to be moved, whichever owner the update names.
		await asA(() => new WorkOrderRepository(db).delete(order.id));
		expect(await moveTo(order.id)).toBeNull();
		expect(await moveTo(gone!.id)).toBeNull();
	});
});
