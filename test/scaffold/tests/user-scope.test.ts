/**
 * USER-1 (#617, #712) — a row that belongs to a user is read and written as that user, or refused, against real Postgres.
 *
 * `memo` declares only `behaviors: [user_tracking]`; `pin` declares the column itself (a nullable string); `synced_memo`
 * syncs from a provider; `memo_book` has no scope and has many of the first two; `photo_card` inherits a user-tracked
 * base; `checklist_item` is a part of a user-tracked owner, and `scan` is one that is also a family child. `connection` is
 * the sign-in starter's.
 *
 *   U-1  no requester: every read and write refuses, naming the repository or the hop, and nothing is written
 *   U-2  `'user'` reads its own rows, `'org'` its members', a superuser everyone's
 *   U-3  `user_tracking` alone is enough to create, read back, list, update and delete; no request body names the user
 *   U-4  a write names a user the requester reads as, or is refused; a job names the owner
 *   U-5  the tenant and the user are stamped together, and each is refused on its own
 *   U-6  a family child belongs to whoever its base row does
 *   U-7  a sync leaves a row its first owner's, and a record nobody owns is refused
 *   U-8  a part can only be put under an owner its writer can read
 *   U-9  an upsert through a child's base never takes another user's part
 *   U-10 the sign-in starter: another user's connection is an id that names no row, whatever the caller does with it
 *   U-11 a row synced before its owner gets that owner on a later run, and then keeps it
 *   U-12 another user's row is not found by a write and by the read before it, with events and without, and nothing is
 *        recorded (LAYER-3)
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { eq } from 'drizzle-orm';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';
import type * as Schema from '../schema';
import { acting } from '../../_acting';

type TenantContext = typeof import('@shared/base-classes/tenant-context');

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let schema: typeof Schema;
let context: TenantContext;
let violations: typeof import('../../../runtime/db-constraint-errors');
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in link-scope.test.ts).
let inScope: any;
let dto: any;
let memos: any;
let memoService: any;
let pins: any;
let books: any;
let synced: any;
let catalog: any;
let photoCards: any;
let checklists: any;
let items: any;
let scans: any;
let connections: any;
let crew: any;
let shifts: any;
let services: Record<'item' | 'photoCard' | 'scan', any>;
let createConnectionStore: typeof import('../../../examples/auth-integrations/runtime/connections/connection-store').createConnectionStore;

const USER_A = '33333333-3333-4333-8333-333333333333';
const USER_B = '44444444-4444-4444-8444-444444444444';
const ADMIN = '55555555-5555-4555-8555-555555555555';
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const NO_ROW = '99999999-9999-4999-8999-999999999999';

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	schema = await import('../schema');
	context = await import('@shared/base-classes/tenant-context');
	violations = await import('../../../runtime/db-constraint-errors');
	({ inScope } = (await import('@gen/generated/relations')) as any);
	dto = {
		...(await import('@gen/modules/memos/dto/create-memo.dto')),
		...(await import('@gen/modules/memos/dto/update-memo.dto')),
		...(await import('@gen/modules/memos/dto/memo-output.dto')),
	};
	const { MemoRepository } = await import('@gen/modules/memos/memo.repository');
	const { MemoService } = await import('@gen/modules/memos/memo.service');
	const { MemoBookRepository } = await import('@gen/modules/memo-books/memo-book.repository');
	const { PinRepository } = await import('@gen/modules/pins/pin.repository');
	const { SyncedMemoRepository } = await import('@gen/modules/synced-memos/synced-memo.repository');
	const { CatalogEntryRepository } = await import('@gen/modules/catalog-entries/catalog-entry.repository');
	const { CardRepository } = await import('@gen/modules/cards/card.repository');
	const { PhotoCardRepository } = await import('@gen/modules/photo-cards/photo-card.repository');
	const { ChecklistRepository } = await import('@gen/modules/checklists/checklist.repository');
	const { ChecklistItemRepository } = await import('@gen/modules/checklist-items/checklist-item.repository');
	const { AttachmentRepository } = await import('@gen/modules/attachments/attachment.repository');
	const { ScanRepository } = await import('@gen/modules/scans/scan.repository');
	const { ConnectionRepository } = await import('@gen/modules/connections/connection.repository');
	const { CrewMemberRepository } = await import('@gen/modules/crew-members/crew-member.repository');
	const { ShiftRepository } = await import('@gen/modules/shifts/shift.repository');
	({ createConnectionStore } = await import('../../../examples/auth-integrations/runtime/connections/connection-store'));
	const { ChecklistItemService } = await import('@gen/modules/checklist-items/checklist-item.service');
	const { PhotoCardService } = await import('@gen/modules/photo-cards/photo-card.service');
	const { ScanService } = await import('@gen/modules/scans/scan.service');
	const db = getTestDb() as any;
	memos = new MemoRepository(db);
	books = new MemoBookRepository(db);
	memoService = acting({ holds: ['memo.create', 'memo.read', 'memo.update', 'memo.delete'] }, new MemoService(memos));
	pins = new PinRepository(db);
	synced = new SyncedMemoRepository(db);
	catalog = new CatalogEntryRepository(db);
	photoCards = new PhotoCardRepository(db, new CardRepository(db));
	checklists = new ChecklistRepository(db);
	items = new ChecklistItemRepository(db);
	scans = new ScanRepository(db, new AttachmentRepository(db));
	connections = new ConnectionRepository(db);
	crew = new CrewMemberRepository(db);
	shifts = new ShiftRepository(db);
	// An item is a part of its checklist and a scan one of its memo, so each asks for its owner's permission.
	services = {
		item: acting({ holds: ['checklist.update'] }, new ChecklistItemService(items)),
		photoCard: acting({ holds: ['photo_card.update', 'photo_card.delete'] }, new PhotoCardService(photoCards)),
		scan: acting({ holds: ['memo.update'] }, new ScanService(scans)),
	};
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await closeDb();
});

const as = <T>(userId: string, fn: () => Promise<T>): Promise<T> => context.withRequester({ userId }, fn);
const asOrg = <T>(orgUserIds: string[], fn: () => Promise<T>): Promise<T> =>
	context.withRequester({ userId: ADMIN, scope: 'org', orgUserIds }, fn);
/** What a job runs as: `tenantRunScope`'s context, with no tenant. */
const asJob = <T>(fn: () => Promise<T>): Promise<T> =>
	context.withRequester({ userId: context.SYSTEM_ACTOR_ID, scope: 'superuser', tenantId: null }, fn);

/** What a call threw, or what it returned instead. */
async function refusal(call: () => Promise<unknown>): Promise<string> {
	try {
		return `returned ${JSON.stringify(await call())}`;
	} catch (err) {
		return `${(err as Error).name}: ${(err as Error).message}`;
	}
}

/** The 4xx body a refused write answers with, the id it names taken out; or what happened instead. */
async function body(write: () => Promise<unknown>, id: string): Promise<unknown> {
	try {
		await write();
	} catch (err) {
		const violation = violations.constraintViolationOf(err);
		return violation
			? JSON.parse(JSON.stringify(violations.constraintViolationBody(violation)).replaceAll(id, '<id>'))
			: String(err);
	}
	return 'written';
}

const labels = (rows: Array<{ label: string }>) => rows.map((r) => r.label).sort();
const allPins = async () => labels(await getTestDb().select().from(schema.pins));

/** One book, a pin of A's and one of B's in it. Raw Drizzle: the point is what a read returns. */
async function seedPins() {
	const db = getTestDb();
	const [book] = await db.insert(schema.memo_books).values({ title: 'Shared' }).returning();
	const [mine, theirs] = await db
		.insert(schema.pins)
		.values([
			{ label: 'a', userId: USER_A, memoBookId: book!.id },
			{ label: 'b', userId: USER_B, memoBookId: book!.id },
		])
		.returning();
	return { bookId: book!.id, mine: mine!.id, theirs: theirs!.id };
}

d('USER-1 — a user-tracked row is read as that user, or refused', () => {
	test('U-1 — no requester: every read and write refuses by name, and nothing is written', async () => {
		const { bookId, theirs } = await seedPins();
		const db = getTestDb() as any;
		const { pins: pinTable } = schema as any;
		const calls: Array<[string, () => Promise<unknown>]> = [
			['PinRepository', () => pins.list()],
			['PinRepository', () => pins.count()],
			['PinRepository', () => pins.findByLabel('b')],
			['PinRepository', () => pins.findByIds([])],
			['PinRepository', () => pins.update(theirs, { label: 'x' })],
			['PinRepository', () => pins.delete(theirs)],
			['PinRepository', () => pins.create({ label: 'x' })],
			['pins', () => books.findById(bookId, { with: { pins: true } })],
			// Written by hand (SCOPE-1): the client scopes `db.query`, and `inScope` is that scope for a plain statement.
			['db.query.pins', async () => db.query.pins.findMany()],
			['PinLoader', async () => db.select().from(pinTable).where(inScope.pins(pinTable, 'PinLoader'))],
			['MemoRepository', () => memos.list()],
		];
		for (const [name, call] of calls) {
			const said = await refusal(call);
			expect(said).toContain('No requester context active');
			expect(said).toContain(name);
		}
		expect(await allPins()).toEqual(['a', 'b']);
	});

	test("U-2 — 'user' reads its own rows, 'org' its members', a superuser everyone's", async () => {
		const { bookId, theirs } = await seedPins();
		const read = async () => ({
			list: labels(await pins.list()),
			count: await pins.count(),
			theirs: (await pins.findById(theirs))?.label ?? null,
			included: labels((await books.findById(bookId, { with: { pins: true } })).pins),
		});
		expect(await as(USER_A, read)).toEqual({ list: ['a'], count: 1, theirs: null, included: ['a'] });
		expect(await asOrg([USER_A, USER_B], read)).toEqual({ list: ['a', 'b'], count: 2, theirs: 'b', included: ['a', 'b'] });
		expect(await asOrg([], read)).toEqual({ list: [], count: 0, theirs: null, included: [] });
		expect(await asJob(read)).toEqual({ list: ['a', 'b'], count: 2, theirs: 'b', included: ['a', 'b'] });
	});

	test('U-3 — `user_tracking` alone: created, read back, listed, updated and deleted, with the user stamped', async () => {
		const memo = await as(USER_A, () => memoService.create({ body: 'first' }));
		expect(memo.userId).toBe(USER_A);
		await as(USER_B, () => memoService.create({ body: 'theirs' }));
		await as(USER_A, async () => {
			expect((await memoService.findById(memo.id)).body).toBe('first');
			expect((await memoService.list()).map((m: any) => m.body)).toEqual(['first']);
			expect((await memoService.update(memo.id, { body: 'second' })).userId).toBe(USER_A);
			await memoService.delete(memo.id);
			expect(await memoService.list()).toEqual([]);
		});
		expect((await getTestDb().select().from(schema.memos)).map((m) => m.body)).toEqual(['theirs']);

		// A create takes the memo's scans with it (PART-4), an update doesn't.
		for (const [schema, takes] of [
			[dto.CreateMemoSchema, 'memoBookId, body, scans'],
			[dto.UpdateMemoSchema, 'memoBookId, body'],
		]) {
			expect(schema.safeParse({ body: 'x', userId: USER_B }).error?.issues.map((i: any) => [i.code, i.message])).toEqual([
				['unrecognized_keys', `Unknown 'userId'. This request takes ${takes}.`],
			]);
			expect(schema.parse({ body: 'x' })).toEqual({ body: 'x' });
		}
		expect(Object.keys(dto.MemoOutputSchema.shape)).toContain('userId');
	});

	test('U-4 — a write names a user the requester reads as, or is refused', async () => {
		const mine = await as(USER_A, () => pins.create({ label: 'mine' }));
		expect(mine.userId).toBe(USER_A);
		expect(await as(USER_A, () => refusal(() => pins.create({ label: 'x', userId: USER_B })))).toContain('CrossUserWriteError');
		expect(await as(USER_A, () => refusal(() => pins.update(mine.id, { userId: USER_B })))).toContain('CrossUserWriteError');
		expect((await as(USER_A, () => pins.update(mine.id, { label: 'kept', userId: USER_A }))).label).toBe('kept');

		// An org admin acts for its members, and for itself.
		const org = [ADMIN, USER_A];
		expect((await asOrg(org, () => pins.create({ label: 'for a', userId: USER_A }))).userId).toBe(USER_A);
		expect((await asOrg(org, () => pins.create({ label: 'own' }))).userId).toBe(ADMIN);
		expect(await asOrg(org, () => refusal(() => pins.create({ label: 'x', userId: USER_B })))).toContain('CrossUserWriteError');

		// A job acts for nobody, so it names the owner.
		expect(await asJob(() => refusal(() => pins.create({ label: 'x' })))).toContain('MissingUserIdError');
		expect((await asJob(() => pins.create({ label: 'job', userId: USER_B }))).userId).toBe(USER_B);
		expect(await allPins()).toEqual(['for a', 'job', 'kept', 'own']);

		// A row that belongs to nobody, where the declared column allows one: a superuser's to write and to read.
		expect(await as(USER_A, () => refusal(() => pins.create({ label: 'x', userId: null })))).toContain('CrossUserWriteError');
		expect((await asJob(() => pins.create({ label: 'nobody', userId: null }))).userId).toBeNull();
		expect(await as(USER_A, async () => labels(await pins.list()))).not.toContain('nobody');
	});

	test('U-5 — the tenant and the user are stamped together, and each is refused on its own', async () => {
		const at = { userId: USER_A, tenantId: TENANT_A };
		const entry = (sku: string, more = {}) =>
			context.withRequester(at, () => catalog.create({ sku, title: 'Bolt', ...more }));
		expect(await entry('one')).toMatchObject(at);
		expect(await refusal(() => entry('two', { tenantId: TENANT_B }))).toContain('CrossTenantWriteError');
		expect(await refusal(() => entry('two', { userId: USER_B }))).toContain('CrossUserWriteError');
		expect(await refusal(() => context.withRequester({ userId: USER_A }, () => catalog.list()))).toContain('MissingTenantIdError');
		expect(await refusal(() => context.withRequester({ tenantId: TENANT_A }, () => catalog.list()))).toContain('MissingUserIdError');
		expect(await refusal(() => catalog.list())).toContain('CatalogEntryRepository');
	});

	test('U-6 — a family child belongs to whoever its base row does', async () => {
		const card = await as(USER_A, () => photoCards.create({ title: 'Lake', url: 'https://example.test/lake.jpg' }));
		expect(card.userId).toBe(USER_A);
		expect(await as(USER_B, () => photoCards.findById(card.id))).toBeNull();
		expect(await refusal(() => photoCards.list())).toContain('No requester context active');
		const forB = { title: 'x', url: 'https://example.test/x.jpg', userId: USER_B };
		expect(await as(USER_A, () => refusal(() => photoCards.create(forB)))).toContain('CrossUserWriteError');
		expect(await as(USER_A, () => refusal(() => photoCards.update(card.id, { userId: USER_B })))).toContain('CrossUserWriteError');
	});

	test('U-7 — a sync leaves a row its first owner’s, and a record nobody owns is refused', async () => {
		const sync = (externalId: string, text: string, userId?: string) =>
			synced.integrationUpsertOne({ externalId, body: text, userId }, 'crm');
		const rows = async () =>
			(await getTestDb().select().from(schema.synced_memos)).map((r) => [r.externalId, r.userId, r.body]);

		await asJob(() => sync('m-1', 'first', USER_A));
		await asJob(() => sync('m-1', 'second', USER_B));
		expect(await rows()).toEqual([['m-1', USER_A, 'second']]);

		// `'system'` is what a run for nobody passes in place of a user.
		expect(await asJob(() => refusal(() => sync('m-2', 'x', 'system')))).toContain('MissingUserIdError');
		expect(await asJob(() => refusal(() => sync('m-2', 'x')))).toContain('MissingUserIdError');

		// The same external id in B's own request: refused, whoever the record names.
		expect(await as(USER_B, () => refusal(() => sync('m-1', 'x', USER_B)))).toContain('OutOfScopeWriteError');
		expect(await as(USER_B, () => refusal(() => sync('m-1', 'x', USER_A)))).toContain('CrossUserWriteError');
		expect(await as(USER_B, () => synced.softDeleteByExternalId('m-1', 'crm'))).toBeNull();
		expect(await rows()).toEqual([['m-1', USER_A, 'second']]);
	});

	test('U-8 — a part can only be put under an owner its writer can read', async () => {
		const [mine, gone] = [
			await as(USER_A, () => checklists.create({ title: 'Mine' })),
			await as(USER_A, () => checklists.create({ title: 'Gone' })),
		];
		const theirs = await as(USER_B, () => checklists.create({ title: 'Theirs' }));
		const under = (checklistId: string) => items.create({ kind: 'text', label: 'x', checklistId });
		const noSuchRow = await as(USER_A, () => body(() => under(NO_ROW), NO_ROW));
		expect(noSuchRow).toMatchObject({ statusCode: 422, code: 'foreign_key_violation' });

		const item = await as(USER_A, () => under(mine.id));
		expect(await as(USER_A, () => body(() => under(theirs.id), theirs.id))).toEqual(noSuchRow);
		expect(await as(USER_A, () => body(() => items.update(item.id, { checklistId: theirs.id }), theirs.id))).toEqual(noSuchRow);

		// Under a soft-deleted owner: no new part, and the parts it has are not found until it is back (LAYER-3).
		const old = await as(USER_A, () => under(gone.id));
		await as(USER_A, () => checklists.delete(gone.id));
		expect(await as(USER_A, () => body(() => under(gone.id), gone.id))).toEqual(noSuchRow);
		const whole = () => as(USER_A, () => items.update(old.id, { label: 'kept', checklistId: gone.id }));
		expect(await whole()).toBeNull();
		await as(USER_A, () => checklists.restore(gone.id));
		expect(await whole()).toMatchObject({ label: 'kept', checklistId: gone.id });

		const owners = await getTestDb().select().from(schema.checklist_items);
		expect(owners.map((r) => [r.label, r.checklistId]).sort()).toEqual([['kept', gone.id], ['x', mine.id]].sort());
		expect(await getTestDb().select().from(schema.checklist_items).where(eq(schema.checklist_items.checklistId, theirs.id))).toEqual([]);
	});

	test('U-9 — an upsert through a child’s base never takes another user’s part', async () => {
		const mine = await as(USER_A, () => memoService.create({ body: 'mine' }));
		const theirs = await as(USER_B, () => memoService.create({ body: 'theirs' }));
		const upsert = (memoId: string, title: string, tx?: unknown) =>
			scans.upsertByNaturalKey({ ref: 'r-1', title, url: 'https://example.test/s.png', memoId }, tx);
		const rows = () =>
			getTestDb()
				.select({ title: schema.attachments.title, memoId: schema.scans.memoId })
				.from(schema.scans)
				.innerJoin(schema.attachments, eq(schema.attachments.id, schema.scans.id));

		await as(USER_B, () => upsert(theirs.id, 'first'));
		expect(await as(USER_A, () => refusal(() => upsert(mine.id, 'taken')))).toContain('OutOfScopeWriteError');
		expect(await rows()).toEqual([{ title: 'first', memoId: theirs.id }]);
		// In a transaction that goes on after the refusal, the base row isn't left half written either.
		await as(USER_A, () =>
			getTestDb().transaction(async (tx) => {
				expect(await refusal(() => upsert(mine.id, 'taken', tx))).toContain('OutOfScopeWriteError');
			}),
		);
		expect(await rows()).toEqual([{ title: 'first', memoId: theirs.id }]);

		await as(USER_B, () => upsert(theirs.id, 'second'));
		expect(await rows()).toEqual([{ title: 'second', memoId: theirs.id }]);
	});

	test('U-10 — the sign-in starter: another user’s connection is an id that names no row', async () => {
		const key = { encrypt: async (text: string) => `sealed:${text}`, decrypt: async (text: string) => text.slice('sealed:'.length) };
		const stored = () => getTestDb().select().from(schema.connections).orderBy(schema.connections.provider);

		// Both wirings hand the store the repository: the service's writes are off (LAYER-3b).
		const store = createConnectionStore(connections, key);
		// The two a person does ask for a permission (ACCESS-2c-2); whose rows they reach is the scope's answer, and what this holds.
		const facade = acting({ holds: ['connection.read', 'connection.disconnect'] }, store.connections);
		const grant = () =>
			store.grantSink.createOrUpdateFromOAuthGrant({ userId: USER_A, provider: 'crm', accessToken: 'a1', refreshToken: 'r1' });
		expect(await as(USER_B, () => refusal(grant))).toContain('CrossUserWriteError');
		await as(USER_A, grant);
		const id = (await as(USER_A, () => facade.listByUser(USER_A)))[0]!.id;

		const before = await stored();
		for (const end of ['disconnect', 'markRequiresReauth'] as const) {
			const answer = (target: string) => as(USER_B, () => refusal(() => facade[end](target)));
			expect([end, await answer(id), await answer(NO_ROW)]).toEqual([end, 'returned undefined', 'returned undefined']);
		}
		const refresh = () => store.tokenWriter.persistRefresh({ connectionId: id, accessToken: 'a2', refreshToken: 'r2', expiresAt: null });
		expect(await as(USER_B, () => refusal(refresh))).toContain(`Connection ${id} not found`);
		expect(await stored()).toEqual(before);

		await as(USER_A, refresh);
		expect(await stored()).toMatchObject([{ id, accessTokenEncrypted: 'sealed:a2', refreshTokenEncrypted: 'sealed:r2' }]);
		await as(USER_A, () => facade.disconnect(id));
		expect(await stored()).toMatchObject([{ id, status: 'revoked', accessTokenEncrypted: null }]);

		// Two sign-ins that finish together, each in its own statement: the table's unique leaves one row, and both succeed.
		const signIn = (accessToken: string) =>
			as(USER_B, () => store.grantSink.createOrUpdateFromOAuthGrant({ userId: USER_B, provider: 'crm', accessToken, refreshToken: 'r' }));
		await Promise.all(['b1', 'b2', 'b3', 'b4'].map(signIn));
		expect((await stored()).filter((row) => row.userId === USER_B)).toHaveLength(1);
	});

	test('U-11 — a row synced before its owner gets that owner on a later run, and then keeps it', async () => {
		const member = (externalId: string) => asJob(() => crew.integrationUpsertOne({ externalId, name: externalId }, 'crm'));
		const shift = (title: string, crew_memberExternalId: string | null) =>
			shifts.integrationUpsertOne({ externalId: 's-1', title, crew_memberExternalId }, 'crm');
		const row = async () => (await getTestDb().select().from(schema.shifts)).map((r) => [r.title, r.userId]);

		await asJob(() => shift('early', 'u-1'));
		expect(await row()).toEqual([['early', null]]);
		const [first, second] = [await member('u-1'), await member('u-2')];
		// Nobody's row is a superuser's alone to write, so a user's own sync can't claim it.
		expect(await as(second.id, () => refusal(() => shift('claimed', 'u-2')))).toContain('OutOfScopeWriteError');

		await asJob(() => shift('owned', 'u-1'));
		expect(await row()).toEqual([['owned', first.id]]);
		expect((await as(first.id, () => shifts.list())).map((r: any) => r.title)).toEqual(['owned']);

		// Another owner upstream, an owner that is gone, and another user's own sync: the row stays with its first owner.
		await asJob(() => shift('moved', 'u-2'));
		await asJob(() => shift('dropped', null));
		expect(await as(second.id, () => refusal(() => shift('taken', 'u-2')))).toContain('OutOfScopeWriteError');
		expect(await row()).toEqual([['dropped', first.id]]);
	});

	test('U-12 — another user’s row is not found by a write, nor by the read before it, and nothing is recorded', async () => {
		const [memo, list] = [
			await as(USER_A, () => memos.create({ body: 'mine' })),
			await as(USER_A, () => checklists.create({ title: 'Mine' })),
		];
		const byB = await as(USER_B, () => memos.create({ body: 'theirs' }));
		const url = 'https://example.test/1.png';
		// A row of A's, by each way a row comes to be a user's; and, for a part, an update that also names an owner.
		const ROWS = [
			['Memo', memoService, memos, memo.id, { body: 'taken' }],
			['PhotoCard', services.photoCard, photoCards, (await as(USER_A, () => photoCards.create({ title: 'Lake', url }))).id, { title: 'taken' }],
			['ChecklistItem', services.item, items, (await as(USER_A, () => items.create({ kind: 'text', label: 'x', checklistId: list.id }))).id, { label: 'taken' }],
			['Scan', services.scan, scans, (await as(USER_A, () => scans.create({ ref: 'r-1', title: 'S', url, memoId: memo.id }))).id, { url: 'taken', memoId: byB.id }],
		] as const;
		const tables = ['memos', 'cards', 'photo_cards', 'checklist_items', 'attachments', 'scans'];
		const stored = async () => Promise.all(tables.map((t) => getTestDb().select().from((schema as any)[t])));

		const published: { type: string }[] = [];
		const bus = { publishMany: async (events: { type: string }[]) => void published.push(...events) };
		const before = await stored();
		for (const [entity, service, repository, id, patch] of ROWS) {
			for (const eventBus of [undefined, bus]) {
				service.eventBus = eventBus;
				for (const target of [id, NO_ROW]) {
					expect(await as(USER_B, () => repository.findForWrite(target, patch))).toBeNull();
					const answers = [
						await as(USER_B, () => refusal(() => service.update(target, patch))),
						await as(USER_B, () => refusal(() => service.delete(target))),
					];
					expect(answers).toEqual(Array(2).fill(`NotFoundError: ${entity} ${target} not found`));
				}
			}
			// The table says whose the row is, not which tenant's: these have none.
			expect(repository.tenantOf(await as(USER_A, () => repository.findById(id)))).toBeUndefined();
		}
		expect(published).toEqual([]);
		expect(await stored()).toEqual(before);

		// Its owner, and an admin who reads its owner's rows, do find it.
		expect(await asOrg([USER_A], () => memoService.update(memo.id, { body: 'edited' }))).toMatchObject({ body: 'edited', userId: USER_A });
		expect(published.map((e) => e.type)).toEqual(['memo.updated', 'memo.field_changed']);
		memoService.eventBus = undefined;
	});

	test('U-12b — a write that names an owner still answers for the row first: a row that isn’t there is not found', async () => {
		const theirs = await as(USER_B, () => checklists.create({ title: 'Theirs' }));
		const memo = await as(USER_B, () => memos.create({ body: 'theirs' }));
		expect(await as(USER_A, () => items.update(NO_ROW, { checklistId: theirs.id }))).toBeNull();
		expect(await as(USER_A, () => scans.update(NO_ROW, { memoId: memo.id }))).toBeNull();
	});
});
