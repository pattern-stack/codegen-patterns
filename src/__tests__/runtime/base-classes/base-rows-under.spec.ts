/**
 * `baseRowsUnder` and the hard delete that asks it (FAM-1): which statements go out, in which order. What they do to real
 * rows, and beside other sessions, is `test/scaffold/tests/family-delete.test.ts`'s.
 */
import { describe, expect, it } from 'bun:test';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, pgTable, timestamp, uuid } from 'drizzle-orm/pg-core';

import { BaseRepository } from '../../../../runtime/base-classes/base-repository';
import type { CascadeWalk } from '../../../../runtime/base-classes/inheritance';
import { tableScope, UNSCOPED, type ScopeConfig } from '../../../../runtime/base-classes/scope-filters';
import {
	CrossTenantDeleteError,
	CrossTenantWriteError,
	withAllTenants,
	withRequester,
} from '../../../../runtime/base-classes/tenant-context';

const key = (name: string) => uuid(name);
const rolls = pgTable('rolls', { id: key('id').primaryKey() });
const items = pgTable('items', { id: key('id').primaryKey(), tenantId: key('tenant_id'), parentId: key('parent_id'), deletedAt: timestamp('deleted_at') });
const photos = pgTable('photos', { id: key('id').primaryKey(), tenantId: key('tenant_id'), rollId: key('roll_id'), frame: integer('frame') });
const marks = pgTable('marks', { id: key('id').primaryKey() });
const stickers = pgTable('stickers', { id: key('id').primaryKey(), itemId: key('item_id') });

const TENANT: ScopeConfig = { tenantScoped: true, tenantColumn: 'tenantId', softDelete: false, userTracking: false };
const tables = {
	rolls: tableScope(rolls, UNSCOPED),
	// A base that soft-deletes and is one user's: the walk must look past both.
	items: tableScope(items, { ...TENANT, softDelete: true, userTracking: true }),
	photos: tableScope(photos, TENANT),
	marks: tableScope(marks, UNSCOPED),
	stickers: tableScope(stickers, UNSCOPED),
};

/**
 * A driver that records each statement and answers a `select` from `answers`, matched by the table it selects FROM and
 * handed out once each: rows as the driver's arrays, `[]` when there is none left.
 */
function driver(answers: Array<[table: string, rows: unknown[][]]>) {
	const sent: Array<{ text: string; values: unknown[] }> = [];
	const left = [...answers];
	const query = async (config: { text: string } | string, values: unknown[] = []) => {
		const text = typeof config === 'string' ? config : config.text;
		sent.push({ text, values });
		const from = /^select .*? from "(\w+)"/.exec(text)?.[1];
		const at = from === undefined ? -1 : left.findIndex(([table]) => table === from);
		return { rows: at === -1 ? [] : left.splice(at, 1)[0]![1] };
	};
	const db = drizzle({ client: { query } as never });
	return { db, sent, texts: () => sent.map((s) => s.text) };
}

function repository(db: unknown, steps: CascadeWalk['steps']) {
	class RollRepository extends BaseRepository<{ id: string }, typeof rolls, never> {
		readonly table = rolls;
		protected override readonly cascades = { from: 'rolls', steps, tables };
	}
	return new RollRepository(db as never);
}

/** The repository of an entity that has a tenant of its own. */
function itemRepository(db: unknown, steps: CascadeWalk['steps']) {
	class ItemRepository extends BaseRepository<{ id: string }, typeof items, never> {
		readonly table = items;
		protected override readonly behaviors = { ...TENANT, tenantScoped: true as const, tenantColumn: 'tenantId', timestamps: false };
		protected override readonly cascades = { from: 'items', steps, tables: { ...tables, items: tableScope(items, TENANT) } };
	}
	return new ItemRepository(db as never);
}

const as = <T>(fn: () => Promise<T>, tenantId = 'tenant-a') => withRequester({ userId: 'u', organizationId: null, tenantId }, fn);
const PHOTO = { rolls: [{ to: 'photos', key: 'rollId', base: 'items' }] };

describe('a hard delete with a family child under it', () => {
	it('locks its own row, then the base rows, then the child rows still there, and deletes in one statement', async () => {
		const { db, sent, texts } = driver([
			['rolls', [['r1']]],
			['items', [['p1'], ['p2']]],
			['photos', [['p1', true]]], // p2 moved to another roll in between
		]);
		await as(() => repository(db, PHOTO).delete('r1', db as never));
		expect(texts()).toEqual([
			'select "id" from "rolls" where "rolls"."id" = $1 for update',
			'select "id" from "items" where "items"."id" = any(array(select "photos"."id" from "photos" where "photos"."roll_id" = any($1))) order by "items"."id" for update',
			'select "id", ("photos"."tenant_id" = $1) from "photos" where (("photos"."id" = any($2)) and ("photos"."roll_id" = any($3))) order by "photos"."id" for update',
			'with "base_rows_1" as (delete from "items" where "items"."id" = any($1) returning "id") delete from "rolls" where "rolls"."id" = $2 returning "id"',
		]);
		// Ids travel as one array parameter, however many there are.
		expect(sent.map((s) => s.values)).toEqual([['r1'], [['r1']], ['tenant-a', ['p1', 'p2'], ['r1']], [['p1'], 'r1']]);
	});

	it('takes nothing when its own row is not in scope', async () => {
		const { db, texts } = driver([]);
		await as(() => repository(db, PHOTO).delete('r1', db as never));
		expect(texts()).toHaveLength(1);
	});

	it('goes on from a base row it takes: every base table and its own row leave in the one statement', async () => {
		const { db, texts } = driver([
			['rolls', [['r1']]],
			['items', [['p1']]],
			['photos', [['p1', true]]],
			['marks', [['s1']]],
			['stickers', [['s1', true]]],
		]);
		const steps = { ...PHOTO, items: [{ to: 'stickers', key: 'itemId', base: 'marks' }] };
		await as(() => repository(db, steps).delete('r1', db as never));
		expect(texts().filter((t) => t.includes('delete from'))).toEqual([
			'with "base_rows_1" as (delete from "items" where "items"."id" = any($1) returning "id"), ' +
				'"base_rows_2" as (delete from "marks" where "marks"."id" = any($2) returning "id") ' +
				'delete from "rolls" where "rolls"."id" = $3 returning "id"',
		]);
	});

	it('visits no row twice, so rows that point at each other end the walk', async () => {
		const { db, texts } = driver([
			['rolls', [['r1']]],
			['items', [['p1']]],
			['photos', [['p1', true]]],
			['items', [['p2']]],
			['items', [['p1']]], // p2's own items point back at p1
		]);
		const steps = { ...PHOTO, items: [{ to: 'items', key: 'parentId' }] };
		await as(() => repository(db, steps).delete('r1', db as never));
		expect(texts().filter((t) => t.includes('"parent_id"'))).toHaveLength(2);
	});

	it("refuses another tenant's row before anything is deleted, and takes it inside withAllTenants()", async () => {
		const answers = (ours: boolean): Array<[string, unknown[][]]> => [
			['rolls', [['r1']]],
			['items', [['p1']]],
			['photos', [['p1', ours]]],
		];
		const refused = driver(answers(false));
		await expect(as(() => repository(refused.db, PHOTO).delete('r1', refused.db as never))).rejects.toThrow(CrossTenantDeleteError);
		expect(refused.texts().some((t) => t.includes('delete from'))).toBe(false);
		// Still the error an app that catches cross-tenant writes knows.
		expect(new CrossTenantDeleteError('RollRepository', 'x', { ownTableTenantScoped: false })).toBeInstanceOf(CrossTenantWriteError);

		const across = driver(answers(true));
		await as(() => withAllTenants(() => repository(across.db, PHOTO).delete('r1', across.db as never)));
		expect(across.texts()[2]).toBe(
			'select "id", true from "photos" where (("photos"."id" = any($1)) and ("photos"."roll_id" = any($2))) order by "photos"."id" for update',
		);
	});

	it("asks its own row's scope once, when it locks it: the delete matches the locked row by id", async () => {
		// Were the scope asked again, a row whose scope moved in between would stay while its base rows went.
		const { db, sent } = driver([
			['items', [['i1']]],
			['marks', [['s1']]],
			['stickers', [['s1', true]]],
		]);
		await as(() => itemRepository(db, { items: [{ to: 'stickers', key: 'itemId', base: 'marks' }] }).delete('I1', db as never));
		expect(sent[0]!.text).toContain('"items"."tenant_id" = ');
		expect(sent.at(-1)).toEqual({
			text:
				'with "base_rows_1" as (delete from "marks" where "marks"."id" = any($1) returning "id") ' +
				'delete from "items" where "items"."id" = $2 returning "id", "tenant_id", "parent_id", "deleted_at"',
			values: [['s1'], 'i1'],
		});
	});

	it("tells the app a way out that works: withAllTenants() only for an entity that has no tenant", () => {
		const said = (ownTableTenantScoped: boolean) => new CrossTenantDeleteError('R', 'x', { ownTableTenantScoped }).message;
		for (const scoped of [true, false]) {
			expect(said(scoped)).toContain('Delete or re-point those rows first, each within its own tenant.');
			expect(said(scoped)).not.toContain('withTenantScope');
		}
		expect(said(false)).toContain('withAllTenants(fn)');
		expect(said(true)).not.toContain('withAllTenants');
	});

	it('gives that advice by the entity being deleted, not by the row that stops it', async () => {
		const theirs: Array<[string, unknown[][]]> = [['photos', [['p1', false]]]];
		const said = (refusal: Promise<unknown>) => refusal.then(() => 'not refused', (error: Error) => error.message);

		const roll = driver([['rolls', [['r1']]], ['items', [['p1']]], ...theirs]);
		expect(await said(as(() => repository(roll.db, PHOTO).delete('r1', roll.db as never)))).toContain('withAllTenants(fn)');

		// The same photo under a row that has a tenant itself: withAllTenants() would refuse that delete, so it is not offered.
		const item = driver([['items', [['i1']]], ['marks', [['p1']]], ...theirs]);
		const refused = await said(as(() => itemRepository(item.db, { items: [{ to: 'photos', key: 'rollId', base: 'marks' }] }).delete('i1', item.db as never)));
		expect(refused).toContain("ItemRepository: refusing a cross-tenant write — delete() would cascade to 1 'photos' row(s) of another tenant.");
		expect(refused).not.toContain('withAllTenants');
	});

	it('asks for a tenant only when a tenant-scoped row is there', async () => {
		const none = driver([['rolls', [['r1']]]]);
		await repository(none.db, PHOTO).delete('r1', none.db as never);
		expect(none.texts().at(-1)).toStartWith('delete from "rolls"');

		const some = driver([
			['rolls', [['r1']]],
			['items', [['p1']]],
		]);
		await expect(repository(some.db, PHOTO).delete('r1', some.db as never)).rejects.toThrow('No requester context active');
	});

	it('asks nothing about a soft delete or a user below its own row: the database takes those rows too', async () => {
		const { db, texts } = driver([
			['rolls', [['r1']]],
			['items', [['p1']]],
			['photos', [['p1', true]]],
			['items', [['p2']]],
		]);
		const steps = { ...PHOTO, items: [{ to: 'items', key: 'parentId' }] };
		await as(() => repository(db, steps).delete('r1', db as never));
		expect(texts().some((t) => t.includes('"items"."parent_id"'))).toBe(true);
		expect(texts().filter((t) => /deleted_at|user_id/.test(t))).toEqual([]);
	});

	it('is one statement, in no transaction, when no step leaves its table', async () => {
		const { db, texts } = driver([]);
		await repository(db, {}).delete('r1');
		expect(texts()).toEqual(['delete from "rolls" where "rolls"."id" = $1 returning "id"']);
	});

	it('names a table the manifest forgot', async () => {
		const { db } = driver([['rolls', [['r1']]]]);
		const steps = { rolls: [{ to: 'gone', key: 'rollId' }] };
		await expect(repository(db, steps).delete('r1', db as never)).rejects.toThrow("CASCADES names 'gone'");
	});
});
