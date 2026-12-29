/**
 * `insert_only: true` (VERSION-1, part 2) against real Postgres, through the GENERATED repository and service.
 *
 * `price_change` (`test/scaffold/entities/price-change-scaffold.yaml`) is a log of a price list: tenant-scoped, a part of
 * the list, with a natural key and a row outside that its rows cascade from.
 *
 * What it holds: a row is added, once, and neither changed nor deleted by anything a repository or service offers; the
 * upsert returns the row that is there as it is; and the row still goes with its owner, or by a cascade.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { acting } from '../../_acting';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';
import type * as Schema from '../schema';

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let s: typeof Schema;
let withRequester: typeof import('@shared/base-classes/tenant-context').withRequester;
let withAllTenants: typeof import('@shared/base-classes/tenant-context').withAllTenants;
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in relation-scope.test.ts).
let changes: any;
let service: any;
let recording: any;
let quiet: any;
let diary: any;
let remarks: any;
let handbooks: any;
let handbookVersions: any;
let knownErrorAnswer: typeof import('@shared/known-errors').knownErrorAnswer;
let published: string[] = [];

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const USER_A = '33333333-3333-4333-8333-333333333333';
const USER_B = '44444444-4444-4444-8444-444444444444';
const NOTHING = '00000000-0000-4000-8000-000000000001';

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	s = await import('../schema');
	({ withRequester, withAllTenants } = await import('@shared/base-classes/tenant-context'));
	const { PriceChangeRepository } = await import('@gen/modules/price-changes/price-change.repository');
	const { PriceChangeService } = await import('@gen/modules/price-changes/price-change.service');
	({ knownErrorAnswer } = await import('@shared/known-errors'));
	const { DiaryEntryRepository } = await import('@gen/modules/diary-entries/diary-entry.repository');
	const { HandbookRepository } = await import('@gen/modules/handbooks/handbook.repository');
	const { HandbookVersionRepository } = await import('@gen/modules/handbook-versions/handbook-version.repository');
	const { HandbookRemarkRepository } = await import('@gen/modules/handbook-remarks/handbook-remark.repository');
	diary = new DiaryEntryRepository(getTestDb());
	handbooks = new HandbookRepository(getTestDb());
	handbookVersions = new HandbookVersionRepository(getTestDb());
	remarks = new HandbookRemarkRepository(getTestDb());
	changes = new PriceChangeRepository(getTestDb());
	// A price change is a part of its list, so the list's permission is the one it asks for.
	const holds = ['price_list.update'];
	service = acting({ holds }, new (PriceChangeService as any)(changes));
	const { DrizzleEventBus } = await import('@shared/subsystems/events/event-bus.drizzle-backend');
	// The same service over the bus an app has, whose events are rows, and over none.
	// The service has no `update` and no `delete` (LAYER-3b); a method of the app's own could still call their bodies.
	class Rewriting extends (PriceChangeService as any) {
		update(id: string, input: object) {
			return (this as any).updateRow(id, input);
		}
		delete(id: string) {
			return (this as any).deleteRow(id);
		}
	}
	recording = acting({ holds }, Object.assign(new (Rewriting as any)(changes), { eventBus: new (DrizzleEventBus as any)(getTestDb()) }));
	quiet = acting({ holds }, Object.assign(new (Rewriting as any)(changes), { eventBus: null }));
	service.eventBus = {
		publishMany: async (events: Array<{ type: string }>) => void published.push(...events.map((e) => e.type)),
	};
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
	published = [];
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await closeDb();
});

const as = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> => withRequester({ userId: null, organizationId: null, tenantId }, fn);
const rows = () => getTestDb().select().from(s.price_changes).orderBy(s.price_changes.entry);

async function outcome(call: () => Promise<unknown>): Promise<string> {
	try {
		await call();
		return 'ok';
	} catch (err) {
		for (let e: any = err; e; e = e.cause) if (typeof e.code === 'string') return e.code;
		return (err as Error).message;
	}
}

async function seed() {
	const db = getTestDb();
	const [list] = await db.insert(s.price_lists).values({ tenantId: A, name: 'Retail' }).returning();
	const [vendor] = await db.insert(s.vendors).values({ name: 'Quoted' }).returning();
	const added: any = await as(A, () => changes.create({ priceListId: list!.id, entry: 1, note: 'opened', vendorId: vendor!.id }));
	return { list: list!, vendor: vendor!, added };
}

d('insert_only — a row is added, and nothing changes it', () => {
	test('every update and delete is refused by the repository, the service has neither, and the row stays as it was', async () => {
		const { added } = await seed();
		const before = await rows();
		const attempts: Record<string, () => Promise<unknown>> = {
			update: () => changes.update(added.id, { note: 'x' }),
			'an empty update': () => changes.update(added.id, {}),
			delete: () => changes.delete(added.id),
			'a row that is not there': () => changes.delete('00000000-0000-4000-8000-000000000001'),
		};
		const got: Record<string, string> = {};
		for (const [name, call] of Object.entries(attempts)) got[name] = await as(A, () => outcome(call));
		expect(got).toEqual(Object.fromEntries(Object.keys(attempts).map((name) => [name, 'insert_only'])));
		expect(['create', 'upsertByNaturalKey', 'update', 'delete'].filter((name) => name in service)).toEqual(['create', 'upsertByNaturalKey']);
		expect(await rows()).toEqual(before);
	});

	test('an update and a delete are refused alike, with events and without, whatever the row is and whatever the update names', async () => {
		const { list, added } = await seed();
		const [own] = await getTestDb().insert(s.price_lists).values({ tenantId: B, name: 'Own' }).returning();
		const mine: any = await as(B, () => changes.create({ priceListId: own!.id, entry: 1, note: 'mine' }));
		const before = await rows();
		const answer = async (call: () => Promise<unknown>) => {
			const known = knownErrorAnswer(await as(B, () => call().then((value) => value, (e: unknown) => e)));
			return known && [known.status, (known.body as { message: string }).message];
		};
		const refused = (what: string) => [409, `A row of price change is only ever added: it can't be ${what}. Add another one instead.`];
		const got: Record<string, unknown> = {};
		const expected: Record<string, unknown> = {};
		for (const [by, on] of Object.entries({ 'the repository': changes, 'a service without events': quiet, 'a service with events': recording })) {
			for (const [row, id] of Object.entries({ 'its own row': mine.id, 'no row': NOTHING, 'another tenant’s row': added.id })) {
				got[`${by}: update ${row}`] = await answer(() => on.update(id, { note: 'x' }));
				got[`${by}: update ${row}, under a list it can’t read`] = await answer(() => on.update(id, { priceListId: list.id }));
				got[`${by}: delete ${row}`] = await answer(() => on.delete(id));
			}
		}
		got['the locked read, naming a list it can’t read'] = await answer(() => changes.findForWrite(mine.id, { priceListId: list.id }));
		for (const [name, call] of Object.entries({
			update: () => changes.update(mine.id, { note: 'x' }),
			delete: () => changes.delete(mine.id),
			'update, by its locked read': () => changes.findForWrite(mine.id, { note: 'x' }),
		})) {
			got[`inside withAllTenants(): ${name}`] = await answer(() => withAllTenants(call));
		}
		for (const name of Object.keys(got)) expected[name] = refused(name.includes('delete') ? 'deleted' : 'updated');
		expect(got).toEqual(expected);
		expect(await rows()).toEqual(before);
		expect(await getTestDb().execute(sql`select type from domain_events`).then((r) => r.rows)).toEqual([]);
	});

	test('an upsert stores one event for the row it adds, and none for the one it finds', async () => {
		const { list } = await seed();
		const recorded = async () => (await getTestDb().execute<{ type: string }>(sql`select type from domain_events order by occurred_at`)).rows.map((r) => r.type);
		await as(A, async () => {
			expect(await recording.upsertByNaturalKey({ priceListId: list.id, entry: 2, note: 'raised' })).toMatchObject({ created: true });
			expect(await recorded()).toEqual(['price_change.created']);
			expect(await recording.upsertByNaturalKey({ priceListId: list.id, entry: 2, note: 'again' })).toMatchObject({ created: false, row: { note: 'raised' } });
			expect(await recorded()).toEqual(['price_change.created']);
		});
	});

	test('to another tenant the answers are those for a row, and a list, that isn’t there', async () => {
		const { list, added } = await seed();
		const [own] = await getTestDb().insert(s.price_lists).values({ tenantId: B, name: 'Own' }).returning();
		const mine: any = await as(B, () => changes.create({ priceListId: own!.id, entry: 1, note: 'mine' }));
		const answer = async (call: (id: string) => Promise<unknown>, id: string) => {
			const err = await as(B, () => call(id).then(() => null, (e: unknown) => e));
			const known = knownErrorAnswer(err);
			return known && { status: known.status, body: JSON.stringify(known.body).replaceAll(id, '<id>') };
		};
		const calls: Record<string, [string, (id: string) => Promise<unknown>]> = {
			update: [added.id, (id) => changes.update(id, { note: 'x' })],
			delete: [added.id, (id) => changes.delete(id)],
			'a row moved to its list': [list.id, (id) => changes.update(mine.id, { priceListId: id })],
			'a row added to its list': [list.id, (id) => changes.create({ priceListId: id, entry: 9, note: 'x' })],
			'an upsert under its list': [list.id, (id) => changes.upsertByNaturalKey({ priceListId: id, entry: 1, note: 'x' })],
		};
		for (const [name, [hidden, call]] of Object.entries(calls)) {
			const theirs = await answer(call, hidden);
			expect(theirs).not.toBeNull();
			expect({ [name]: theirs }).toEqual({ [name]: await answer(call, NOTHING) });
		}
	});

	test('an upsert adds a row, or returns the one that is there untouched, announcing only what it added', async () => {
		const { list, added } = await seed();
		await as(A, async () => {
			const second = await service.upsertByNaturalKey({ priceListId: list.id, entry: 2, note: 'raised' });
			expect(second).toMatchObject({ created: true, row: { entry: 2, note: 'raised' } });
			expect(published).toEqual(['price_change.created']);
			const before = await rows();
			published = [];
			const again = await service.upsertByNaturalKey({ priceListId: list.id, entry: 1, note: 'rewritten', vendorId: null });
			expect(again).toEqual({ created: false, changed: false, row: added });
			expect(await rows()).toEqual(before);
			expect(published).toEqual([]);
		});
	});

	test('twenty at once on one key: one row, one of them created it', async () => {
		const { list } = await seed();
		const results: any[] = await as(A, () =>
			Promise.all(Array.from({ length: 20 }, (_, i) => changes.upsertByNaturalKey({ priceListId: list.id, entry: 7, note: `n${i}` }))),
		);
		expect(results.filter((r) => r.created)).toHaveLength(1);
		expect(new Set(results.map((r) => `${r.row.id} ${r.row.note}`)).size).toBe(1);
	});

	test('a batch by hand: the row that is there keeps its values, the new one is added, and each says which it is', async () => {
		const { list, added } = await seed();
		await as(A, async () => {
			const key = { conflictTarget: ['priceListId', 'entry'] };
			const batch = [
				{ priceListId: list.id, entry: 1, note: 'rewritten' },
				{ priceListId: list.id, entry: 5, note: 'fifth' },
			];
			const written = await changes.upsertRows(batch, key);
			expect(written.map((w: any) => w.created)).toEqual([false, true]);
			expect(written[0].row).toEqual(added);
			expect((await rows()).map((r) => [r.entry, r.note])).toEqual([[1, 'opened'], [5, 'fifth']]);
			// One key twice in a batch is the batch's mistake, as in every upsert, and adds nothing.
			const twice: any = await changes.upsertRows([{ priceListId: list.id, entry: 6, note: 'a' }, { priceListId: list.id, entry: 6, note: 'b' }], key).catch((e: unknown) => e);
			expect(twice.name).toBe('RepeatedKeyError');
			expect(await rows()).toHaveLength(2);
		});
	});

	test('another user’s upsert on the same key is refused, says nothing of the row, and leaves it', async () => {
		const asUser = <T>(userId: string, fn: () => Promise<T>) => withRequester({ userId, organizationId: null, tenantId: null }, fn);
		const mine: any = await asUser(USER_A, () => diary.create({ entry: 1, note: 'private' }));
		const stored = () => getTestDb().select().from(s.diary_entries);
		const before = await stored();
		for (const call of [() => diary.upsertByNaturalKey({ entry: 1, note: 'x' }), () => diary.upsertRows([{ entry: 2, note: 'y' }, { entry: 1, note: 'x' }], { conflictTarget: ['entry'] })]) {
			const err: any = await asUser(USER_B, () => call().then((value: unknown) => ({ value }), (e: unknown) => e));
			expect(err.name).toBe('OutOfScopeWriteError');
			const said = JSON.stringify([err.message, err.details, knownErrorAnswer(err)]);
			for (const secret of ['private', mine.id, USER_A]) expect(said).not.toContain(secret);
		}
		// The batch's new row went with it.
		expect(await stored()).toEqual(before);
		expect(await asUser(USER_A, () => diary.upsertByNaturalKey({ entry: 1, note: 'again' }))).toEqual({ created: false, changed: false, row: mine });
	});

	test('another tenant’s upsert on the same key never reaches the row', async () => {
		const { list } = await seed();
		const before = await rows();
		expect(await as(B, () => outcome(() => changes.upsertByNaturalKey({ priceListId: list.id, entry: 1, note: 'x' })))).toBe('23503');
		expect(await rows()).toEqual(before);
	});
});

d('insert_only — a log under a version', () => {
	const book = (tenantId: string) =>
		as(tenantId, async () => {
			const owner = await handbooks.create({ title: 'Staff' });
			const version = await handbookVersions.create({ handbookId: owner.id, code: 'staff' });
			return { version, remark: await remarks.create({ handbookVersionId: version.id, entry: 1, text: 'first' }) };
		});
	const stored = () => getTestDb().select().from(s.handbook_remarks).orderBy(s.handbook_remarks.entry);

	test('a draft takes rows; a frozen version takes none, not even one that is there; and no state lets one change', async () => {
		const { version, remark } = await book(A);
		await as(A, async () => {
			const again = { handbookVersionId: version.id, entry: 1, text: 'rewritten' };
			expect(await remarks.upsertByNaturalKey(again)).toEqual({ created: false, changed: false, row: remark });
			expect(await outcome(() => remarks.update(remark.id, { text: 'x' }))).toBe('insert_only');
			await handbookVersions.publish(version.id);
			const before = await stored();
			expect(await outcome(() => remarks.upsertByNaturalKey(again))).toBe('version_frozen');
			expect(await outcome(() => remarks.create({ handbookVersionId: version.id, entry: 2, text: 'x' }))).toBe('version_frozen');
			expect(await outcome(() => remarks.update(remark.id, { text: 'x' }))).toBe('insert_only');
			expect(await outcome(() => remarks.delete(remark.id))).toBe('insert_only');
			expect(await stored()).toEqual(before);
		});
	});

	test('to another tenant, a frozen version is one that isn’t there', async () => {
		const { version } = await book(A);
		await as(A, () => handbookVersions.publish(version.id));
		for (const call of [
			(id: string) => remarks.create({ handbookVersionId: id, entry: 1, text: 'x' }),
			(id: string) => remarks.upsertByNaturalKey({ handbookVersionId: id, entry: 1, text: 'x' }),
		]) {
			const answer = async (id: string) => {
				const known = knownErrorAnswer(await as(B, () => call(id).then(() => null, (e: unknown) => e)));
				return known && { status: known.status, body: JSON.stringify(known.body).replaceAll(id, '<id>') };
			};
			expect(await answer(version.id)).toMatchObject({ status: 422 });
			expect(await answer(version.id)).toEqual(await answer(NOTHING));
		}
	});
});

d('insert_only — the database’s own deletes go through', () => {
	test('a row goes with its owner, and with a row outside that it cascades from', async () => {
		const { list, vendor } = await seed();
		await as(A, () => changes.create({ priceListId: list.id, entry: 2, note: 'kept' }));
		await getTestDb().delete(s.vendors).where(eq(s.vendors.id, vendor.id));
		expect((await rows()).map((r) => r.entry)).toEqual([2]);
		await getTestDb().delete(s.price_lists).where(eq(s.price_lists.id, list.id));
		expect(await rows()).toEqual([]);
	});
});
