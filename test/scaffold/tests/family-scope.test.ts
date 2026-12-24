/**
 * FAM-2 (docs/specs/FAM-2.md) — a family's base row is in scope only while its child's owner is, against real Postgres.
 *
 * The graph is the album family (`test/scaffold/entities/album-item-scaffold.yaml` and the files beside it), through the
 * generated repositories: `clip_item` is a kind of `album_item` and part of a `clip_reel`, which soft-deletes and is one
 * user's; `item_tag` is part of the BASE; `print_order` refers to it.
 *
 *   FS-1  a soft-deleted reel hides the clip's base row and tag from every read, and a restore brings them back
 *   FS-2  another user's reel does the same, and a write through the base finds nothing; its own user reads everything
 *   FS-3  over HTTP: the clips' list answers after its reel is deleted
 *   FS-4  a real orphan is not a hidden row: it is still found
 *   FS-5  a base row hidden by a soft delete isn't there for an update or a delete by its id (LAYER-3); an upsert by its key still finds it
 *   FS-6  an upsert that finds another user's hidden base row is refused; one of a base row that hides nothing isn't
 *   FS-7  the base, every kind that goes through it, and every part of it need a user: a caller with only a tenant is refused, the app's own work isn't
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { sql } from 'drizzle-orm';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

import type { getTestDb as GetTestDb, truncateAll as TruncateAll, closeDb as CloseDb } from './setup';

type TenantContext = typeof import('@shared/base-classes/tenant-context');

let getTestDb: typeof GetTestDb;
let truncateAll: typeof TruncateAll;
let closeDb: typeof CloseDb;
let withRequester: TenantContext['withRequester'];
let systemActor: TenantContext['systemActor'];
let MissingUserIdError: TenantContext['MissingUserIdError'];
let PAIR_WRITE: typeof import('@shared/base-classes/inheritance').PAIR_WRITE;
// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here (as in relation-scope.test.ts).
let albums: any, items: any, tags: any, reels: any, clips: any, orders: any, shelves: any, rolls: any, photos: any;

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '33333333-3333-4333-8333-333333333333';
const USER_OTHER = '44444444-4444-4444-8444-444444444444';

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	({ getTestDb, truncateAll, closeDb } = await import('./setup'));
	({ withRequester, systemActor, MissingUserIdError } = await import('@shared/base-classes/tenant-context'));
	({ PAIR_WRITE } = await import('@shared/base-classes/inheritance'));
	const db = getTestDb() as any;
	albums = new (await import('@gen/modules/albums/album.repository')).AlbumRepository(db);
	items = new (await import('@gen/modules/album-items/album-item.repository')).AlbumItemRepository(db);
	tags = new (await import('@gen/modules/item-tags/item-tag.repository')).ItemTagRepository(db);
	reels = new (await import('@gen/modules/clip-reels/clip-reel.repository')).ClipReelRepository(db);
	clips = new (await import('@gen/modules/clip-items/clip-item.repository')).ClipItemRepository(db, items);
	orders = new (await import('@gen/modules/print-orders/print-order.repository')).PrintOrderRepository(db);
	shelves = new (await import('@gen/modules/shelves/shelf.repository')).ShelfRepository(db);
	rolls = new (await import('@gen/modules/photo-rolls/photo-roll.repository')).PhotoRollRepository(db);
	photos = new (await import('@gen/modules/photo-items/photo-item.repository')).PhotoItemRepository(db, items);
});

beforeEach(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await truncateAll();
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await closeDb();
});

const as = <T>(fn: () => Promise<T>, userId = USER): Promise<T> => withRequester({ userId, tenantId: TENANT }, fn);

/** One album with a clip on USER's reel and a plain text, each with a tag, and an order for a print of the clip. */
async function seed() {
	return as(async () => {
		const album = await albums.create({ title: 'Trip' });
		const reel = await reels.create({ name: 'Reel' });
		const clip = await clips.create({ caption: 'clip', albumId: album.id, seconds: 9, reelId: reel.id });
		const text = await items.create({ caption: 'text', albumId: album.id, kind: 'text' });
		for (const item of [clip, text]) await tags.create({ label: item.caption, itemId: item.id });
		await orders.create({ copies: 1, itemId: clip.id });
		return { album, reel, clip, text };
	});
}
type Seeded = Awaited<ReturnType<typeof seed>>;

const captionsOf = (rows: Array<{ caption: string }>) => rows.map((r) => r.caption).sort();

/** Rows as the DATABASE holds them, whatever any scope says. */
async function stored(table: string, column: string): Promise<string[]> {
	const { rows } = await getTestDb().execute(sql.raw(`SELECT ${column} AS v FROM ${table} ORDER BY 1`));
	return rows.map((r) => String(r.v));
}

/** What every way to read the base row says. */
const reads = (s: Seeded, userId?: string) =>
	as(async () => {
		const tagged = (await tags.list({ with: { item: true } })) as Array<{ label: string; item: { caption: string } | null }>;
		const [order] = (await orders.list({ with: { item: true } })) as Array<{ item: { caption: string } | null }>;
		return {
			child: (await clips.findById(s.clip.id))?.id ?? null,
			byId: (await items.findById(s.clip.id))?.caption ?? null,
			byIds: captionsOf(await items.findByIds([s.clip.id, s.text.id])),
			list: captionsOf(await items.list()),
			count: await items.count(),
			finder: captionsOf(await items.findByAlbumId(s.album.id)),
			allKinds: captionsOf(await items.findAllKinds()),
			kindById: (await items.findKindById(s.clip.id))?.caption ?? null,
			kind: captionsOf(await items.listKind('clip')),
			kindCount: await items.countKind('clip'),
			flat: captionsOf(await clips.listFlat()),
			// A part of the base, by its own read and by its hop into the base; and another entity's reference to it.
			tags: tagged.map((t) => `${t.label}:${t.item?.caption}`).sort(),
			ordered: order?.item?.caption ?? null,
			orphans: captionsOf(await items.findOrphans()),
		};
	}, userId);

const SEEN = {
	byId: 'clip',
	byIds: ['clip', 'text'],
	list: ['clip', 'text'],
	count: 2,
	finder: ['clip', 'text'],
	allKinds: ['clip', 'text'],
	kindById: 'clip',
	kind: ['clip'],
	kindCount: 1,
	flat: ['clip'],
	tags: ['clip:clip', 'text:text'],
	ordered: 'clip',
	orphans: [],
};
const HIDDEN = {
	child: null,
	byId: null,
	byIds: ['text'],
	list: ['text'],
	count: 1,
	finder: ['text'],
	allKinds: ['text'],
	kindById: null,
	kind: [],
	kindCount: 0,
	flat: [],
	tags: ['text:text'],
	ordered: null,
	orphans: [],
};

d("FAM-2 — a base row is in scope only while its child's owner is", () => {
	test("FS-1 — a soft-deleted reel hides its clip's base row and tag; nothing is written; a restore brings them back", async () => {
		const s = await seed();
		expect(await reads(s)).toEqual({ child: s.clip.id, ...SEEN });

		await as(() => reels.delete(s.reel.id));
		expect(await reads(s)).toEqual(HIDDEN);
		expect(await stored('album_items', 'caption')).toEqual(['clip', 'text']);
		expect(await stored('item_tags', 'label')).toEqual(['clip', 'text']);

		await getTestDb().execute(sql`UPDATE clip_reels SET deleted_at = NULL WHERE id = ${s.reel.id}`);
		expect(await reads(s)).toEqual({ child: s.clip.id, ...SEEN });
	});

	test("FS-2 — so does a reel that is another user's; a write through the base finds nothing", async () => {
		const s = await seed();
		expect(await reads(s, USER_OTHER)).toEqual(HIDDEN);
		expect(await as(() => items.update(s.clip.id, { caption: 'taken' }), USER_OTHER)).toBeNull();
		await as(() => items.delete(s.clip.id), USER_OTHER);
		expect(await stored('album_items', 'caption')).toEqual(['clip', 'text']);
		expect(await reads(s)).toEqual({ child: s.clip.id, ...SEEN });
	});

	test('FS-4 — a real orphan is still found, beside a hidden clip', async () => {
		const s = await seed();
		const lost = await as(() => clips.create({ caption: 'lost', albumId: s.album.id, seconds: 1, reelId: s.reel.id }));
		await getTestDb().execute(sql`DELETE FROM clip_items WHERE id = ${lost.id}`);
		await as(() => reels.delete(s.reel.id));
		expect(captionsOf(await as(() => items.findOrphans()))).toEqual(['lost']);
		expect(captionsOf(await as(() => items.list()))).toEqual(['lost', 'text']);
	});

	test("FS-5 — a base row hidden by a soft delete isn't there for an update or a delete by its id; an upsert by its key still finds it", async () => {
		const s = await seed();
		await as(() => reels.delete(s.reel.id));
		expect(await as(() => items.update(s.clip.id, { caption: 'renamed' }))).toBeNull();
		expect(await as(() => items.delete(s.clip.id))).toBeNull();
		const clip = { caption: 'clip', albumId: s.album.id, seconds: 10, reelId: s.reel.id };
		expect(await as(() => clips.upsertByNaturalKey(clip))).toMatchObject({ row: { id: s.clip.id, seconds: 10 }, created: false });
	});

	test("FS-6 — an upsert that finds another user's hidden base row is refused, and writes nothing", async () => {
		const s = await seed();
		const theirs = await as(() => reels.create({ name: 'Theirs' }), USER_OTHER);
		const clip = { caption: 'clip', albumId: s.album.id };
		const refused = /outside the caller's scope/;
		await expect(as(() => clips.upsertByNaturalKey({ ...clip, seconds: 1, reelId: theirs.id }), USER_OTHER)).rejects.toThrow(refused);
		// The base's half alone, as a kind's upsert calls it: the child's own guard doesn't stand behind it here.
		await expect(as(() => items.upsertByNaturalKey({ ...clip, kind: 'clip' }, undefined, PAIR_WRITE), USER_OTHER)).rejects.toThrow(refused);
		expect(await stored('clip_items', 'seconds')).toEqual(['9']);

		const text = { caption: 'text', albumId: s.album.id, kind: 'text' };
		expect(await as(() => items.upsertByNaturalKey(text), USER_OTHER)).toMatchObject({ row: { id: s.text.id }, created: false });
		expect(await as(() => clips.upsertByNaturalKey({ ...clip, seconds: 10, reelId: s.reel.id }))).toMatchObject({ row: { id: s.clip.id, seconds: 10 }, created: false });
	});

	test("FS-7 — with clips behind a user's reel, a photo needs a user too wherever it goes through the base", async () => {
		const s = await seed();
		const photo = await as(async () => {
			const roll = await rolls.create({ name: 'Roll', shelfId: (await shelves.create({ name: 'Shelf' })).id });
			return photos.create({ caption: 'photo', albumId: s.album.id, frame: 1, rollId: roll.id });
		});
		const tenantOnly = <T>(fn: () => Promise<T>): Promise<T> => withRequester({ tenantId: TENANT }, fn);
		const text = { caption: 'text', albumId: s.album.id, kind: 'text' };
		for (const call of [
			() => items.list(),
			() => items.findById(s.text.id),
			() => items.update(s.text.id, { caption: 'taken' }),
			() => items.upsertByNaturalKey(text),
			() => items.delete(s.text.id),
			() => photos.listFlat(),
			() => photos.findWithBase(photo.id),
			() => photos.update(photo.id, { caption: 'taken' }),
			() => photos.upsertByNaturalKey({ caption: 'photo', albumId: s.album.id, frame: 2, rollId: photo.rollId }),
			() => photos.delete(photo.id),
			// A part of the base follows it, a text's too.
			() => tags.list(),
			() => tags.create({ label: 'mine', itemId: s.text.id }),
		]) {
			await expect(tenantOnly(call)).rejects.toThrow(MissingUserIdError);
		}
		expect(await stored('album_items', 'caption')).toEqual(['clip', 'photo', 'text']);
		expect(await stored('item_tags', 'label')).toEqual(['clip', 'text']);
		// Its own row, without its base, follows nobody; and the app's own work is a superuser.
		expect((await tenantOnly(() => photos.findById(photo.id)))?.id).toBe(photo.id);
		expect(captionsOf(await withRequester(systemActor(TENANT), () => items.list()))).toEqual(['clip', 'photo', 'text']);
	});
});

d('FAM-2 — over HTTP', () => {
	let app: any;
	let request: any;

	beforeAll(async () => {
		if (!SHOULD_RUN_SCAFFOLD) return;
		const { Test } = await import('@nestjs/testing');
		const supertest = (await import('supertest')).default;
		const { AppModule } = await import('../src/app.module');
		const { ClipItemsModule } = await import('@gen/modules/clip-items/clip-items.module');
		const { ClipReelsModule } = await import('@gen/modules/clip-reels/clip-reels.module');
		@Module({ imports: [AppModule, ClipItemsModule, ClipReelsModule] })
		class ClipsApp {}
		app = (await Test.createTestingModule({ imports: [ClipsApp] }).compile()).createNestApplication();
		app.use((_req: unknown, _res: unknown, next: () => void) => withRequester({ userId: USER, tenantId: TENANT }, () => next()));
		await app.init();
		request = supertest(app.getHttpServer());
	});

	afterAll(async () => {
		if (!SHOULD_RUN_SCAFFOLD) return;
		await app?.close();
	});

	test('FS-3 — GET /clip_items answers 200 after DELETE /clip_reels/:id, without the hidden clip', async () => {
		const s = await seed();
		const kept = await as(async () => {
			const reel = await reels.create({ name: 'Kept' });
			return clips.create({ caption: 'kept', albumId: s.album.id, seconds: 1, reelId: reel.id });
		});
		expect((await request.get('/clip_items').expect(200)).body.items).toHaveLength(2);
		await request.delete(`/clip_reels/${s.reel.id}`).expect(204);
		const after = await request.get('/clip_items').expect(200);
		expect(after.body.items.map((c: { id: string }) => c.id)).toEqual([kept.id]);
		expect(after.body.total).toBe(1);
	});
});
