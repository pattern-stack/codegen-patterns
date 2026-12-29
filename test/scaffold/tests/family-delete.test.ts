/**
 * FAM-1 (docs/specs/FAM-1.md) — a base row leaves with its family child, against real Postgres.
 *
 * A family child (`inherits:`) is one thing in two rows. Its key points at its base, so deleting the base deletes the
 * child; deleting something ELSE the child hangs under used to delete the child's row only. The graph is the album
 * family (`test/scaffold/entities/album-item-scaffold.yaml` and the files beside it), through the generated repositories:
 *
 *   shelf ← photo_roll ← photo_item    `part_of`, two levels; photo_item also belongs to a GLOBAL film_stock (cascade)
 *   scanner ← scan_item                `belongs_to`, `on_delete: cascade`; the scanner is one user's
 *   clip_reel ← clip_item              `part_of`; the reel soft-deletes and is one user's
 *   album_item ← item_tag              a part of the BASE
 *   print_order → photo_roll, album_item   `restrict`, the default
 *   photo_roll → photo_item, album_item    its cover, `restrict` too: an owner that points at its own part
 *   photo_item ← photo_note, a kind of annotation → album_item   `restrict` too: a second base table under the roll
 *   kiosk ← flyer, a kind of label_template   `on_delete: cascade`, and upserted by its base's natural key (UPSERT-1)
 *
 *   FD-1  deleting the roll takes the photo's base row and its tag; the album's other kinds stay
 *   FD-2  so does deleting the shelf, two levels up
 *   FD-3  so does deleting the scanner a scan belongs to
 *   FD-4  a base that is itself an owner: what hangs under its child leaves with ITS base row too
 *   FD-5  a delete the caller may not make takes nothing: another tenant's roll, another user's scanner
 *   FD-6  a cascade that would take another tenant's base row is refused before anything is deleted; `withAllTenants()` is
 *         the way across
 *   FD-7  a `restrict` reference to the roll refuses its delete: every row is still there
 *   FD-8  so does one to the BASE row
 *   FD-9  photos added just before, added during, and moved away; a caller's own transaction
 *   FD-10 over HTTP, through the generated module as emitted
 *   FD-11 an owner that points at its own part, or at that part's base row, can still be deleted
 *   FD-12 two base tables under one owner, one pointing at the other: both go, and an outsider still refuses
 *   FD-13 the delete and a child's upsert meet, in one transaction and in two: no orphan, and the caller goes on
 *
 * A child HIDDEN behind its owner, not deleted with it (the clip and its soft-deleting reel), is FAM-2's.
 *
 * Every delete ends with `whole()`: no orphan left, and the read across kinds answers.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { Global, Module } from '@nestjs/common';
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { scaffoldDatabaseUrl } from '../harness-env';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { accessStep, as as signedInAs, signIn } from './sign-in';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';

type TenantContext = typeof import('@shared/base-classes/tenant-context');

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let withRequester: TenantContext['withRequester'];
let withAllTenants: TenantContext['withAllTenants'];
let CrossTenantWriteError: TenantContext['CrossTenantWriteError'];
let violations: typeof import('../../../runtime/db-constraint-errors');
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in relation-scope.test.ts).
let albums: any, items: any, tags: any, shelves: any, rolls: any, photos: any, stocks: any, scanners: any, scans: any;
let reels: any, clips: any, orders: any, communications: any, communicationParts: any, annotations: any, notes: any;
let kiosks: any, labels: any, flyers: any;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const USER_OTHER = '44444444-4444-4444-8444-444444444444';

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	({ withRequester, withAllTenants, CrossTenantWriteError } = await import('@shared/base-classes/tenant-context'));
	violations = await import('../../../runtime/db-constraint-errors');
	const db = getTestDb() as any;
	albums = new (await import('@gen/modules/albums/album.repository')).AlbumRepository(db);
	items = new (await import('@gen/modules/album-items/album-item.repository')).AlbumItemRepository(db);
	tags = new (await import('@gen/modules/item-tags/item-tag.repository')).ItemTagRepository(db);
	shelves = new (await import('@gen/modules/shelves/shelf.repository')).ShelfRepository(db);
	rolls = new (await import('@gen/modules/photo-rolls/photo-roll.repository')).PhotoRollRepository(db);
	photos = new (await import('@gen/modules/photo-items/photo-item.repository')).PhotoItemRepository(db, items);
	stocks = new (await import('@gen/modules/film-stocks/film-stock.repository')).FilmStockRepository(db);
	scanners = new (await import('@gen/modules/scanners/scanner.repository')).ScannerRepository(db);
	scans = new (await import('@gen/modules/scan-items/scan-item.repository')).ScanItemRepository(db, items);
	reels = new (await import('@gen/modules/clip-reels/clip-reel.repository')).ClipReelRepository(db);
	clips = new (await import('@gen/modules/clip-items/clip-item.repository')).ClipItemRepository(db, items);
	orders = new (await import('@gen/modules/print-orders/print-order.repository')).PrintOrderRepository(db);
	annotations = new (await import('@gen/modules/annotations/annotation.repository')).AnnotationRepository(db);
	notes = new (await import('@gen/modules/photo-notes/photo-note.repository')).PhotoNoteRepository(db, annotations);
	kiosks = new (await import('@gen/modules/kiosks/kiosk.repository')).KioskRepository(db);
	labels = new (await import('@gen/modules/label-templates/label-template.repository')).LabelTemplateRepository(db);
	flyers = new (await import('@gen/modules/flyers/flyer.repository')).FlyerRepository(db, labels);
	communications = new (await import('@gen/modules/communications/communication.repository')).CommunicationRepository(db);
	communicationParts = new (
		await import('@gen/modules/communication-parts/communication-part.repository')
	).CommunicationPartRepository(db);
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await closeDb();
});

const as = <T>(fn: () => Promise<T>, tenantId = TENANT_A, userId = USER): Promise<T> =>
	withRequester({ userId, organizationId: null, tenantId }, fn);

/** One album with an item of every kind, each with a tag, and everything the items hang under. */
async function seed() {
	return as(async () => {
		const album = await albums.create({ title: 'Trip' });
		const shelf = await shelves.create({ name: 'Shelf' });
		const roll = await rolls.create({ name: 'Roll', shelfId: shelf.id });
		const scanner = await scanners.create({ name: 'Scanner', userId: USER });
		const reel = await reels.create({ name: 'Reel', userId: USER });
		const photo = await photos.create({ caption: 'photo', albumId: album.id, frame: 1, rollId: roll.id });
		const scan = await scans.create({ caption: 'scan', albumId: album.id, dpi: 300, scannerId: scanner.id });
		const clip = await clips.create({ caption: 'clip', albumId: album.id, seconds: 9, reelId: reel.id });
		const text = await items.create({ caption: 'text', albumId: album.id, kind: 'text' });
		for (const item of [photo, scan, clip, text]) await tags.create({ label: item.caption, itemId: item.id });
		return { album, shelf, roll, scanner, reel, photo, scan, clip, text };
	});
}

/** Rows as the DATABASE holds them, whatever any scope says. */
async function stored(table: string, column: string): Promise<string[]> {
	const { rows } = await getTestDb().execute(sql.raw(`SELECT ${column} AS v FROM ${table} ORDER BY 1`));
	return rows.map((r) => String(r.v));
}
const captions = () => stored('album_items', 'caption');
const tagLabels = () => stored('item_tags', 'label');

const captionsOf = (rows: Array<{ caption: string }>) => rows.map((r) => r.caption).sort();

/** The invariant: no base row without its child, and the read across kinds answers with exactly these. */
async function whole(expected: string[]): Promise<void> {
	expect(captionsOf(await as(() => items.findOrphans()))).toEqual([]);
	expect(captionsOf(await as(() => items.findAllKinds()))).toEqual(expected);
}

const errorOf = async (fn: () => Promise<unknown>): Promise<unknown> => fn().then(() => 'nothing was thrown', (e) => e);

/** The `{ code }` a write's constraint violation answers with, or the error itself. */
async function violationOf(fn: () => Promise<unknown>): Promise<unknown> {
	const err = await errorOf(fn);
	const violation = violations.constraintViolationOf(err);
	return violation ? violations.constraintViolationBody(violation).code : err;
}

d('FAM-1 — a hard delete takes the base row of every family child it cascades to', () => {
	test('FD-1 — deleting the roll takes the photo, its base row and its tag, and no other kind; and it returns the roll', async () => {
		const s = await seed();
		expect(await as(() => rolls.delete(s.roll.id))).toEqual(s.roll);
		expect(await stored('photo_items', 'id')).toEqual([]);
		expect(await captions()).toEqual(['clip', 'scan', 'text']);
		expect(await tagLabels()).toEqual(['clip', 'scan', 'text']);
		expect(captionsOf(await as(() => items.findByAlbumId(s.album.id)))).toEqual(['clip', 'scan', 'text']);
		await whole(['clip', 'scan', 'text']);
	});

	test('FD-2 — so does deleting the shelf, two levels up', async () => {
		const s = await seed();
		await as(() => shelves.delete(s.shelf.id));
		expect(await stored('photo_rolls', 'id')).toEqual([]);
		expect(await captions()).toEqual(['clip', 'scan', 'text']);
		expect(await tagLabels()).toEqual(['clip', 'scan', 'text']);
		await whole(['clip', 'scan', 'text']);
	});

	test('FD-3 — so does deleting the scanner a scan belongs to (`belongs_to`, `on_delete: cascade`)', async () => {
		const s = await seed();
		await as(() => scanners.delete(s.scanner.id));
		expect(await captions()).toEqual(['clip', 'photo', 'text']);
		expect(await tagLabels()).toEqual(['clip', 'photo', 'text']);
		await whole(['clip', 'photo', 'text']);
	});

	test('FD-4 — deleting a base row takes what its CHILD owns, base rows included', async () => {
		const id = (n: number) => `a0000000-0000-4000-8000-00000000000${n}`;
		const run = (stmt: ReturnType<typeof sql>) => getTestDb().execute(stmt);
		// Two meetings. The transcript is the first one's; one of its parts is filed under the SECOND communication, so
		// only the walk down through the transcript can find that part's base row.
		for (const n of [1, 2]) {
			await run(sql`INSERT INTO communications (id, tenant_id, kind, occurred_at, source, external_id)
			              VALUES (${id(n)}, ${TENANT_A}, 'meeting', now(), 'src', ${`ext-${n}`})`);
			await run(sql`INSERT INTO meetings (id, tenant_id, title, starts_at) VALUES (${id(n)}, ${TENANT_A}, 'm', now())`);
		}
		await run(sql`INSERT INTO meeting_transcripts (id, tenant_id, meeting_id) VALUES (${id(3)}, ${TENANT_A}, ${id(1)})`);
		await run(sql`INSERT INTO communication_participant_roles (id, kind, role) VALUES (${id(4)}, 'meeting', 'host')`);
		await run(sql`INSERT INTO communication_participants (id, communication_id, role_id, communication_kind, tenant_id)
		              VALUES (${id(5)}, ${id(2)}, ${id(4)}, 'meeting', ${TENANT_A})`);
		// One live, one whose base row is soft-deleted: the database takes the child row of both.
		for (const [n, deletedAt] of [
			[6, null],
			[7, new Date()],
		] as const) {
			await run(sql`INSERT INTO communication_parts (id, communication_id, tenant_id, kind, sequence, deleted_at)
			              VALUES (${id(n)}, ${id(2)}, ${TENANT_A}, 'meeting', ${n}, ${deletedAt})`);
			await run(sql`INSERT INTO transcript_communication_parts (id, tenant_id, transcript_id, participant_id, text)
			              VALUES (${id(n)}, ${TENANT_A}, ${id(3)}, ${id(5)}, 'hello')`);
		}

		await as(() => communications.delete(id(1)));
		expect(await stored('meetings', 'id')).toEqual([id(2)]);
		expect(await stored('transcript_communication_parts', 'id')).toEqual([]);
		// `communication_part` soft-deletes, but the child rows are really gone, so both base rows are too.
		expect(await stored('communication_parts', 'id')).toEqual([]);
		expect(await as(() => communicationParts.findOrphans())).toEqual([]);
		expect((await as(() => communications.findAllKinds())).map((c: { id: string }) => c.id)).toEqual([id(2)]);
	});

	test('FD-5 — a delete the caller may not make takes nothing, and the one they may leaves no orphan', async () => {
		const s = await seed();
		const all = ['clip', 'photo', 'scan', 'text'];
		expect(await as(() => rolls.delete(s.roll.id), TENANT_B)).toBeNull();
		expect(await as(() => scanners.delete(s.scanner.id), TENANT_A, USER_OTHER)).toBeNull();
		expect(await captions()).toEqual(all);
		expect(await stored('photo_rolls', 'name')).toEqual(['Roll']);
		expect(await stored('scanners', 'name')).toEqual(['Scanner']);
		expect((await errorOf(() => as(() => withAllTenants(() => rolls.delete(s.roll.id))))) as Error).toBeInstanceOf(
			CrossTenantWriteError,
		);
		expect(await captions()).toEqual(all);

		await as(() => rolls.delete(s.roll.id));
		await as(() => scanners.delete(s.scanner.id));
		expect(await captions()).toEqual(['clip', 'text']);
		await whole(['clip', 'text']);
	});

	/** A film stock has no tenant, and a photo of each tenant belongs to it: the one way a cascade meets another tenant's row (KEY-1). */
	async function sharedStock(s: Awaited<ReturnType<typeof seed>>) {
		const theirs = await as(async () => {
			const album = await albums.create({ title: 'Theirs' });
			const roll = await rolls.create({ name: 'B', shelfId: (await shelves.create({ name: 'B' })).id });
			return { album, roll };
		}, TENANT_B);
		const stock = await as(() => stocks.create({ name: 'ISO 400' }));
		for (const [tenant, album, roll] of [
			[TENANT_A, s.album.id, s.roll.id],
			[TENANT_B, theirs.album.id, theirs.roll.id],
		] as const) {
			await as(
				() => photos.create({ caption: `on stock ${tenant[0]}`, albumId: album, frame: 2, rollId: roll, filmStockId: stock.id }),
				tenant,
			);
		}
		return stock;
	}

	test("FD-6 — a cascade that would take another tenant's base row is refused whole", async () => {
		const s = await seed();
		const before = await captions();
		const stock = await sharedStock(s);
		const stocked = await captions();
		expect(await errorOf(() => as(() => stocks.delete(stock.id)))).toBeInstanceOf(CrossTenantWriteError);
		expect(await stored('film_stocks', 'name')).toEqual(['ISO 400']);
		expect(await stored('photo_items', 'frame')).toEqual(['1', '2', '2']);
		expect(await captions()).toEqual(stocked);

		await as(() => withAllTenants(() => stocks.delete(stock.id)));
		expect(await stored('film_stocks', 'name')).toEqual([]);
		expect(await captions()).toEqual(before);
		await whole(['clip', 'photo', 'scan', 'text']);
	});

	test("FD-6 — another tenant's scanner can't be named at all: the key is held to the tenant (KEY-1)", async () => {
		const s = await seed();
		const theirs = await as(() => albums.create({ title: 'Theirs' }), TENANT_B);
		const scan = () => scans.create({ caption: 'B scan', albumId: theirs.id, dpi: 1, scannerId: s.scanner.id });
		expect(await violationOf(() => as(scan, TENANT_B))).toBe('foreign_key_violation');
		expect(await captions()).toEqual(['clip', 'photo', 'scan', 'text']);
	});

	test('FD-6 — a caller that catches the refusal in its own transaction and goes on has lost nothing', async () => {
		const s = await seed();
		const stock = await sharedStock(s);
		const stocked = await captions();
		await as(() =>
			getTestDb().transaction(async (tx) => {
				expect(await errorOf(() => stocks.delete(stock.id, tx))).toBeInstanceOf(CrossTenantWriteError);
				await albums.update(s.album.id, { title: 'Went on' }, tx);
			}),
		);
		// The caller's own write is kept, and so is every row the refused delete had already met.
		expect(await stored('albums', 'title')).toEqual(['Theirs', 'Went on']);
		expect(await stored('film_stocks', 'name')).toEqual(['ISO 400']);
		expect(await stored('photo_items', 'frame')).toEqual(['1', '2', '2']);
		expect(await captions()).toEqual(stocked);

		// Both of A's photos are on this roll.
		await as(() => rolls.delete(s.roll.id));
		await whole(['clip', 'scan', 'text']);
	});

	test('FD-7 — a `restrict` reference to the roll refuses it: roll, photo, base row and tag are all still there', async () => {
		const s = await seed();
		const all = ['clip', 'photo', 'scan', 'text'];
		const order = await as(() => orders.create({ copies: 1, rollId: s.roll.id }));
		expect(await violationOf(() => as(() => rolls.delete(s.roll.id)))).toBe('still_referenced');
		expect(await stored('photo_rolls', 'name')).toEqual(['Roll']);
		expect(await stored('photo_items', 'frame')).toEqual(['1']);
		expect(await captions()).toEqual(all);
		expect(await tagLabels()).toEqual(all);

		await as(() => orders.delete(order.id));
		await as(() => rolls.delete(s.roll.id));
		await whole(['clip', 'scan', 'text']);
	});

	test('FD-8 — a `restrict` reference to the BASE row refuses the delete of the roll', async () => {
		const s = await seed();
		const order = await as(() => orders.create({ copies: 1, itemId: s.photo.id }));
		expect(await violationOf(() => as(() => rolls.delete(s.roll.id)))).toBe('still_referenced');
		expect(await stored('photo_items', 'frame')).toEqual(['1']);
		expect(await captions()).toEqual(['clip', 'photo', 'scan', 'text']);

		await as(() => orders.delete(order.id));
		await as(() => rolls.delete(s.roll.id));
		await whole(['clip', 'scan', 'text']);
	});
});

d('FAM-1 — an owner that points at its own part can still be deleted (`restrict`, the default)', () => {
	test('FD-11 — a roll whose cover is one of its photos', async () => {
		const s = await seed();
		await as(() => rolls.update(s.roll.id, { coverPhotoId: s.photo.id }));
		await as(() => rolls.delete(s.roll.id));
		expect(await stored('photo_rolls', 'name')).toEqual([]);
		await whole(['clip', 'scan', 'text']);
	});

	test("FD-11 — a roll whose cover is that photo's base row, deleted from the shelf above it too", async () => {
		const s = await seed();
		await as(() => rolls.update(s.roll.id, { coverItemId: s.photo.id }));
		await as(() => shelves.delete(s.shelf.id));
		expect(await stored('photo_rolls', 'name')).toEqual([]);
		await whole(['clip', 'scan', 'text']);
	});
});

d('FAM-1 — two base tables under one roll, one pointing at the other (`restrict`, the default)', () => {
	/** The photo's note: its base row, an annotation, refers to the photo's own base row. */
	const annotate = (s: Awaited<ReturnType<typeof seed>>) =>
		as(() => notes.create({ body: 'note', itemId: s.photo.id, position: 1, photoId: s.photo.id }));

	test('FD-12 — both leave with the roll, whichever points at which', async () => {
		const s = await seed();
		await annotate(s);
		await as(() => rolls.delete(s.roll.id));
		expect(await stored('photo_notes', 'position')).toEqual([]);
		expect(await stored('annotations', 'body')).toEqual([]);
		expect(await as(() => annotations.findOrphans())).toEqual([]);
		await whole(['clip', 'scan', 'text']);
	});

	test('FD-12 — an annotation that is NOT leaving still refuses it, and nothing is gone', async () => {
		const s = await seed();
		await annotate(s);
		await as(() => annotations.create({ body: 'mark', itemId: s.photo.id, kind: 'mark' }));
		expect(await violationOf(() => as(() => rolls.delete(s.roll.id)))).toBe('still_referenced');
		expect(await stored('annotations', 'body')).toEqual(['mark', 'note']);
		expect(await stored('photo_rolls', 'name')).toEqual(['Roll']);
		await getTestDb().execute(sql`DELETE FROM annotations WHERE body = 'mark'`);
		await as(() => rolls.delete(s.roll.id));
		await whole(['clip', 'scan', 'text']);
	});
});

d('FAM-1 — the delete and what runs beside it', () => {
	/** A second session, as another request has. */
	async function withSession<T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> {
		const pool = new Pool({ connectionString: scaffoldDatabaseUrl(), max: 1 });
		const client = await pool.connect();
		try {
			return await fn(client);
		} finally {
			client.release();
			await pool.end();
		}
	}
	/** Resolves once `n` sessions wait for a lock, so each step below runs in the order it is written. */
	async function untilBlocked(n: number): Promise<void> {
		for (let i = 0; i < 200; i++) {
			const { rows } = await getTestDb().execute(
				sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
			);
			if (Number(rows[0]!.n) >= n) return;
			await new Promise((r) => setTimeout(r, 25));
		}
		throw new Error(`no ${n} session(s) blocked on a lock after 5 s`);
	}

	test('FD-9 — a photo added just before the delete goes with it', async () => {
		const s = await seed();
		await withSession(async (other) => {
			await other.query('BEGIN');
			const { rows } = await other.query(
				`INSERT INTO album_items (caption, kind, album_id, tenant_id) VALUES ('late', 'photo', $1, $2) RETURNING id`,
				[s.album.id, TENANT_A],
			);
			await other.query(`INSERT INTO photo_items (id, frame, roll_id, tenant_id) VALUES ($1, 2, $2, $3)`, [
				rows[0].id,
				s.roll.id,
				TENANT_A,
			]);
			const deleting = as(() => rolls.delete(s.roll.id)); // waits for the insert's lock on the roll
			await untilBlocked(1);
			await other.query('COMMIT');
			await deleting;
		});
		expect(await captions()).toEqual(['clip', 'scan', 'text']);
		await whole(['clip', 'scan', 'text']);
	});

	test('FD-9 — a photo added while the delete runs waits for it, then fails its key and leaves no base row', async () => {
		const s = await seed();
		await withSession((holder) =>
			withSession(async (adder) => {
				// Holds the photo's base row, so the delete stops after it has locked the roll and before it is done.
				await holder.query('BEGIN');
				await holder.query('SELECT id FROM album_items WHERE id = $1 FOR UPDATE', [s.photo.id]);
				const deleting = as(() => rolls.delete(s.roll.id));
				await untilBlocked(1);

				await adder.query('BEGIN');
				const { rows } = await adder.query(
					`INSERT INTO album_items (caption, kind, album_id, tenant_id) VALUES ('too late', 'photo', $1, $2) RETURNING id`,
					[s.album.id, TENANT_A],
				);
				const adding = violationOf(() =>
					adder.query('INSERT INTO photo_items (id, frame, roll_id, tenant_id) VALUES ($1, 2, $2, $3)', [
						rows[0].id,
						s.roll.id,
						TENANT_A,
					]),
				);
				await untilBlocked(2);
				await holder.query('COMMIT');
				await deleting;
				expect(await adding).toBe('foreign_key_violation');
				await adder.query('ROLLBACK');
			}),
		);
		expect(await captions()).toEqual(['clip', 'scan', 'text']);
		await whole(['clip', 'scan', 'text']);
	});

	test('FD-9 — a photo moved to another roll during the delete keeps its base row; the ones left go', async () => {
		const s = await seed();
		const other = await as(() => rolls.create({ name: 'Other', shelfId: s.shelf.id }));
		const moving = await as(() => photos.create({ caption: 'moving', albumId: s.album.id, frame: 2, rollId: s.roll.id }));
		await withSession(async (session) => {
			await session.query('BEGIN');
			await session.query('UPDATE photo_items SET roll_id = $1 WHERE id = $2', [other.id, moving.id]);
			const deleting = as(() => rolls.delete(s.roll.id));
			await untilBlocked(1);
			await session.query('COMMIT');
			await deleting;
		});
		expect(await stored('photo_rolls', 'name')).toEqual(['Other']);
		expect(await captions()).toEqual(['clip', 'moving', 'scan', 'text']);
		await whole(['clip', 'moving', 'scan', 'text']);
	});

	test("FD-9 — inside a caller's transaction: gone within it, back when it rolls back", async () => {
		const s = await seed();
		const all = ['clip', 'photo', 'scan', 'text'];
		let within: string[] = [];
		const rolledBack = await errorOf(() =>
			as(() =>
				getTestDb().transaction(async (tx) => {
					await rolls.delete(s.roll.id, tx);
					const { rows } = await tx.execute(sql`SELECT caption FROM album_items ORDER BY 1`);
					within = rows.map((r) => String(r.caption));
					throw new Error('the caller changed its mind');
				}),
			),
		);
		expect((rolledBack as Error).message).toBe('the caller changed its mind');
		expect(within).toEqual(['clip', 'scan', 'text']);
		expect(await captions()).toEqual(all);
		await whole(all);
	});

	/** Each flyer by its code, from both its rows: a base row with no child reads `<code>: orphan`. */
	const flyersStored = () =>
		stored('label_templates b LEFT JOIN flyers f USING (id)', "code || ': ' || CASE WHEN f.id IS NULL THEN 'orphan' ELSE coalesce(size, '-') END");

	test("FD-13 — in one transaction: the delete, a child's upsert that fails on its savepoint, and the caller goes on", async () => {
		const [closed, open] = [await kiosks.create({ name: 'closed' }), await kiosks.create({ name: 'open' })];
		await flyers.create({ code: 'gone', kioskId: closed.id });
		await (getTestDb() as any).transaction(async (tx: any) => {
			await kiosks.delete(closed.id, tx);
			// The base's row is written first, then the key refuses the flyer: the savepoint takes both back.
			expect(await violationOf(() => flyers.upsertByNaturalKey({ code: 'late', kioskId: closed.id }, tx))).toBe('foreign_key_violation');
			await flyers.upsertByNaturalKey({ code: 'kept', size: 'A4', kioskId: open.id }, tx);
			// A delete the caller takes back brings the kiosk and both rows of the flyer back, and the transaction goes on.
			await errorOf(() =>
				tx.transaction(async (savepoint: any) => {
					await kiosks.delete(open.id, savepoint);
					throw new Error('taken back');
				}),
			);
			expect(await flyers.upsertByNaturalKey({ code: 'kept', size: 'A5' }, tx)).toMatchObject({ created: false, baseCreated: false });
		});
		expect(await flyersStored()).toEqual(['kept: A5']);
		await kiosks.delete(open.id);
		expect(await flyersStored()).toEqual([]);
	});

	test('FD-13 — a child upserted while the delete runs waits for it, fails its key, and its caller goes on with no base row left', async () => {
		const kiosk = await kiosks.create({ name: 'closing' });
		await flyers.create({ code: 'held', kioskId: kiosk.id });
		await withSession(async (holder) => {
			// Holds the flyer's base row, so the delete stops after it has locked the kiosk and before it is done.
			await holder.query('BEGIN');
			await holder.query(`SELECT id FROM label_templates WHERE code = 'held' FOR UPDATE`);
			const deleting = kiosks.delete(kiosk.id);
			await untilBlocked(1);
			const adding = (getTestDb() as any).transaction(async (tx: any) => {
				const refused = await violationOf(() => flyers.upsertByNaturalKey({ code: 'late', kioskId: kiosk.id }, tx));
				await flyers.upsertByNaturalKey({ code: 'after', size: 'A5' }, tx);
				return refused;
			});
			await untilBlocked(2);
			await holder.query('COMMIT');
			await deleting;
			expect(await adding).toBe('foreign_key_violation');
		});
		expect(await flyersStored()).toEqual(['after: A5']);
	});

	test('FD-13 — an upsert of a child that is being deleted waits, and then writes both rows anew or neither', async () => {
		const kiosk = await kiosks.create({ name: 'closing' });
		const leaving = async (code: string) => flyers.create({ code, kioskId: kiosk.id });
		await leaving('names the kiosk');
		await leaving('names none');
		const upserts: Array<Promise<unknown>> = [];
		await (getTestDb() as any).transaction(async (tx: any) => {
			await kiosks.delete(kiosk.id, tx);
			upserts.push(violationOf(() => flyers.upsertByNaturalKey({ code: 'names the kiosk', size: 'A5', kioskId: kiosk.id })));
			upserts.push(flyers.upsertByNaturalKey({ code: 'names none', size: 'A5' }));
			await untilBlocked(2);
		});
		expect(await upserts[0]).toBe('foreign_key_violation');
		expect(await upserts[1]).toMatchObject({ created: true, baseCreated: true });
		expect(await flyersStored()).toEqual(['names none: A5']);
	});
});

d('FAM-1 — over HTTP', () => {
	let app: any;
	let request: any;

	beforeAll(async () => {
		if (!SHOULD_RUN_SCAFFOLD) return;
		const { Test } = await import('@nestjs/testing');
		const supertest = (await import('supertest')).default;
		const { OPENAPI_REGISTRY, OpenApiRegistry } = await import('@shared/openapi');
		const { DatabaseModule } = await import('../shared/database/database.module');
		const { PhotoRollsModule } = await import('@gen/modules/photo-rolls/photo-rolls.module');
		const { FilmStocksModule } = await import('@gen/modules/film-stocks/film-stocks.module');

		@Global()
		@Module({
			providers: [{ provide: OPENAPI_REGISTRY, useFactory: () => new OpenApiRegistry() }],
			exports: [OPENAPI_REGISTRY],
		})
		class OpenApiModule {}
		@Module({ imports: [...(await accessStep()), await signIn(), DatabaseModule, OpenApiModule, PhotoRollsModule, FilmStocksModule] })
		class RollsApp {}

		app = (await Test.createTestingModule({ imports: [RollsApp] }).compile()).createNestApplication();
		await app.init();
		request = signedInAs(supertest, app, { userId: USER, tenantId: TENANT_A });
	});

	afterAll(async () => {
		if (!SHOULD_RUN_SCAFFOLD) return;
		await app?.close();
	});

	test('FD-10 — DELETE /photo_rolls/:id takes the photo, its base row and its tag', async () => {
		const s = await seed();
		expect((await request.delete(`/photo_rolls/${s.roll.id}`)).status).toBeLessThan(300);
		expect(await stored('photo_rolls', 'name')).toEqual([]);
		expect(await captions()).toEqual(['clip', 'scan', 'text']);
		expect(await tagLabels()).toEqual(['clip', 'scan', 'text']);
		await whole(['clip', 'scan', 'text']);
	});

	test("FD-10 — a delete that another tenant's rows stop is a 409 that does not say whose they are", async () => {
		const s = await seed();
		const stock = await as(() => stocks.create({ name: 'ISO 400' }));
		await as(async () => {
			const album = await albums.create({ title: 'Theirs' });
			const roll = await rolls.create({ name: 'B', shelfId: (await shelves.create({ name: 'B' })).id });
			await photos.create({ caption: 'theirs', albumId: album.id, frame: 2, rollId: roll.id, filmStockId: stock.id });
		}, TENANT_B);
		const res = await request.delete(`/film_stocks/${stock.id}`);
		expect(res.status).toBe(409);
		expect(res.body.code).toBe('rows_out_of_reach');
		expect(JSON.stringify(res.body)).not.toContain(TENANT_B);
		expect(await stored('film_stocks', 'name')).toEqual(['ISO 400']);
		await as(() => rolls.delete(s.roll.id));
		await whole(['clip', 'scan', 'text']);
	});
});
