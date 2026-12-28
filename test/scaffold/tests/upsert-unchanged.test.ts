/**
 * IMPORT-1 against real Postgres: an upsert leaves alone a row whose named values are the ones there, and says so
 * (`changed`); a row the caller may not write is refused, never called unchanged.
 *
 * The tables are this file's own, in a schema of their own, and the repositories are written by hand in the shape the
 * generator prints, so what is held here is the runtime. A family child is `inheritance-writes.test.ts`.
 *
 * It needs the scaffold's database and nothing the scaffold generates. With no database it fails: it has no skip.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { date, integer, jsonb, numeric, pgSchema, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';

import { BaseRepository, type BehaviorConfig, type ConflictKey, type UpsertStatement } from '../../../runtime/base-classes/base-repository';
import { fillDerivedColumns, KindMismatchError, OutOfScopeWriteError, RepeatedKeyError } from '../../../runtime/base-classes/inheritance';
import { withRequester } from '../../../runtime/base-classes/tenant-context';
import { scaffoldDatabaseUrl } from '../harness-env';

const s = pgSchema('upsert_unchanged');
const id = () => uuid('id').primaryKey().defaultRandom();
const stamps = {
	createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
	updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
};
const purchases = s.table('purchases', {
	id: id(),
	tenantId: uuid('tenant_id'),
	source: text('source').notNull(),
	reference: varchar('reference', { length: 40 }).notNull(),
	amount: numeric('amount', { precision: 14, scale: 2 }),
	meta: jsonb('meta'),
	day: date('day'),
	note: text('note').default('none'),
	deletedAt: timestamp('deleted_at', { withTimezone: true }),
	...stamps,
});
const slots = s.table('slots', { id: id(), room: text('room').notNull(), shelf: integer('shelf'), note: text('note') });
const steps = s.table('steps', { id: id(), step: numeric('step', { precision: 6, scale: 2 }).notNull(), note: text('note') });
const households = s.table('households', { id: id(), slug: text('slug').notNull(), name: text('name') });
const preferences = s.table('preferences', { id: id(), userId: uuid('user_id'), key: text('key').notNull(), value: text('value') });
const items = s.table('items', { id: id(), kind: text('kind').notNull().default('plain'), source: text('source').notNull(), note: text('note') });
const days = s.table('days', { id: id(), day: date('day').notNull(), note: text('note') });
const folders = s.table('folders', { id: uuid('id').primaryKey(), kind: text('kind').notNull() });
const pages = s.table('pages', { id: id(), code: text('code').notNull(), folderId: uuid('folder_id'), folderKind: text('folder_kind') });
const entries = s.table('entries', { id: id(), code: text('code').notNull(), note: text('note'), ...stamps });
/** A tree: a row names another of the same table. */
const nodes = s.table('nodes', { id: id(), code: text('code').notNull(), parentId: uuid('parent_id').references((): any => nodes.id), note: text('note') });
/** What an entity `key` is stored in, a name a query of its own could use for something else. */
const keyTable = s.table('keys', { id: id(), code: text('code').notNull(), note: text('note') });

const DDL = `
DROP SCHEMA IF EXISTS upsert_unchanged CASCADE;
CREATE SCHEMA upsert_unchanged;
SET search_path TO upsert_unchanged;
CREATE TABLE purchases (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid, source text NOT NULL CHECK (source IN ('bank', 'card')),
  reference varchar(40) NOT NULL, amount numeric(14,2), meta jsonb, day date, note text DEFAULT 'none', deleted_at timestamptz,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, UNIQUE (tenant_id, source, reference));
CREATE UNIQUE INDEX purchases_no_tenant ON purchases (source, reference) WHERE tenant_id IS NULL;
CREATE TABLE slots (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), room text NOT NULL, shelf integer, note text, UNIQUE NULLS NOT DISTINCT (room, shelf));
CREATE TABLE steps (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), step numeric(6,2) NOT NULL UNIQUE, note text);
CREATE TABLE households (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), slug text NOT NULL UNIQUE, name text);
CREATE TABLE preferences (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, key text NOT NULL UNIQUE, value text);
CREATE TABLE items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL DEFAULT 'plain', source text NOT NULL UNIQUE, note text);
CREATE TABLE entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, note text, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
CREATE TABLE days (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), day date NOT NULL UNIQUE, note text);
CREATE TABLE nodes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, parent_id uuid REFERENCES nodes (id), note text);
CREATE TABLE keys (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, note text);
CREATE TABLE folders (id uuid PRIMARY KEY, kind text NOT NULL, UNIQUE (id, kind));
CREATE TABLE pages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE, folder_id uuid, folder_kind text,
  FOREIGN KEY (folder_id, folder_kind) REFERENCES folders (id, kind));
`;

type Row = Record<string, any>;
const bare = { timestamps: false, softDelete: false, userTracking: false, tenantScoped: false } as const;

/** `pages.folderKind` is copied from the folder the row names (`match:`). */
const FOLDER_KIND = [{ key: 'folderKind', sources: [{ fkKey: 'folderId', fkColumn: pages.folderId, parentTable: folders, parentId: folders.id, parentValue: folders.kind }] }];

/** Any of the tables, with the key and the behaviors of its own. `onRead` runs between the write and the read after it. */
function repository(table: any, key: ConflictKey, behaviors: Partial<BehaviorConfig> = {}, discriminator: string | null = null) {
	class Repo extends BaseRepository<Row, any, never> {
		protected readonly table = table;
		protected override readonly behaviors: BehaviorConfig = { ...bare, ...behaviors } as BehaviorConfig;
		protected override readonly discriminator = discriminator;
		protected override deriveColumns(data: Row, mode: 'create' | 'update'): Row {
			return table === pages ? fillDerivedColumns('page', data, mode, FOLDER_KIND) : data;
		}
		onRead: (() => Promise<void>) | undefined;
		one(row: Row, tx?: any) {
			return this.upsertRow(row, key, tx);
		}
		many(rows: Row[], tx?: any) {
			return this.upsertRows(rows, key, tx);
		}
		/** In a transaction of the caller's, which nothing runs again. */
		alone(rows: Row[]) {
			return db.transaction((tx: any) => this.upsertRows(rows, key, tx));
		}
		protected override underKeys(on: any, statement: UpsertStatement, k: ConflictKey): any {
			const read = super.underKeys(on, statement, k);
			const hook = this.onRead;
			return hook ? hook().then(() => read) : read;
		}
	}
	return new Repo(db);
}

let pool: Pool;
let db: any;
beforeAll(async () => {
	pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
	await pool.query(DDL);
	db = drizzle({ client: pool });
});
afterAll(async () => {
	await pool.query('DROP SCHEMA IF EXISTS upsert_unchanged CASCADE');
	await pool.end();
});
beforeEach(async () => {
	await pool.query(
		`TRUNCATE ${['purchases', 'slots', 'steps', 'households', 'preferences', 'items', 'entries', 'days', 'pages', 'folders', 'nodes', 'keys']
			.map((name) => `upsert_unchanged.${name}`)
			.join(', ')}`,
	);
});

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const OTHER_USER = '44444444-4444-4444-8444-444444444444';
const as = <T>(tenantId: string | null, userId: string, fn: () => Promise<T>): Promise<T> =>
	withRequester({ userId, organizationId: null, tenantId }, fn);

const query = async (statement: string): Promise<any[]> => (await pool.query(statement)).rows;
/** What would show a write: the row version, and the time it was last changed. */
const versions = (table: string, order = 'id') => query(`SELECT xmin::text AS xmin, ctid::text AS ctid, * FROM upsert_unchanged.${table} ORDER BY ${order}`);
const flags = (written: Array<{ created: boolean; changed: boolean }>) => written.map(({ created, changed }) => (created ? 'new' : changed ? 'changed' : 'same'));

const purchaseKey: ConflictKey = { conflictTarget: ['source', 'reference'], noTenantIndex: true };
const purchase = () => repository(purchases, purchaseKey, { timestamps: true, tenantScoped: true, tenantColumn: 'tenantId', tenantNullable: true });
const bought = (reference: string, over: Row = {}): Row => ({
	source: 'bank',
	reference,
	amount: '12.50',
	meta: { a: 1, b: [2, 3] },
	day: '2027-03-12',
	...over,
});

describe('a row whose values are the same is not written', () => {
	test('new, changed and unchanged rows of two shapes come back in input order, and an unchanged one keeps its version', async () => {
		await as(TENANT_A, USER, () => purchase().many([bought('a'), bought('b'), bought('c'), bought('d')]));
		const before = await versions('purchases', 'reference');
		const written = await as(TENANT_A, USER, () =>
			purchase().many([
				bought('new'),
				// `12.5` is `12.50`, and `jsonb` compares by content.
				bought('a', { amount: '12.5', meta: { b: [2, 3], a: 1 } }),
				bought('b', { amount: '13' }),
				{ source: 'bank', reference: 'c', note: 'none' },
				{ source: 'bank', reference: 'd', note: 'paid' },
				{ source: 'bank', reference: 'other-new' },
			]),
		);
		expect(flags(written)).toEqual(['new', 'same', 'changed', 'same', 'changed', 'new']);
		expect(written.map(({ row }) => row.reference)).toEqual(['new', 'a', 'b', 'c', 'd', 'other-new']);
		expect(written[1]!.row.amount).toBe('12.50');
		const after = await versions('purchases', 'reference');
		const at = (rows: any[], reference: string) => rows.find((r) => r.reference === reference);
		for (const reference of ['a', 'c']) expect(at(after, reference)).toEqual(at(before, reference));
		for (const reference of ['b', 'd']) {
			expect(at(after, reference).xmin).not.toBe(at(before, reference).xmin);
			expect(at(after, reference).updated_at.getTime()).toBeGreaterThan(at(before, reference).updated_at.getTime());
		}
	});

	test('one row, again: the whole row back, and nothing written', async () => {
		const first = await as(TENANT_A, USER, () => purchase().one(bought('a')));
		const before = await versions('purchases');
		const again = await as(TENANT_A, USER, () => purchase().one(bought('a')));
		expect([first.created, first.changed, again.created, again.changed]).toEqual([true, true, false, false]);
		expect(again.row).toEqual(first.row);
		expect(await versions('purchases')).toEqual(before);
	});

	test('a row that names only its key is never changed', async () => {
		await as(TENANT_A, USER, () => purchase().one(bought('a')));
		const before = await versions('purchases');
		const [written] = await as(TENANT_A, USER, () => purchase().many([{ source: 'bank', reference: 'a' }]));
		expect(flags([written!])).toEqual(['same']);
		expect((await versions('purchases'))[0]!.updated_at).toEqual(before[0]!.updated_at);
	});

	test('with no tenant, under the index for those rows', async () => {
		await as(null, USER, () => purchase().many([bought('a'), bought('b')]));
		const before = await versions('purchases', 'reference');
		const written = await as(null, USER, () => purchase().many([bought('b'), bought('a', { day: '2027-03-13' })]));
		expect(flags(written)).toEqual(['same', 'changed']);
		expect((await versions('purchases', 'reference'))[1]).toEqual(before[1]!);
	});

	test('a key whose empty values are equal', async () => {
		const slot = () => repository(slots, { conflictTarget: ['room', 'shelf'], emptyValuesEqual: true });
		await slot().many([{ room: 'attic', shelf: null, note: 'x' }, { room: 'attic', shelf: 1, note: 'y' }]);
		const before = await versions('slots', 'note');
		const written = await slot().many([{ room: 'attic', shelf: 1, note: 'y' }, { room: 'attic', note: 'x' }, { room: 'shed', note: 'z' }]);
		expect(flags(written)).toEqual(['same', 'same', 'new']);
		expect(written.map(({ row }) => row.note)).toEqual(['y', 'x', 'z']);
		expect((await versions('slots', 'note')).slice(0, 2)).toEqual(before);
	});

	test('a decimal key that is equal only to Postgres', async () => {
		const step = () => repository(steps, { conflictTarget: ['step'] });
		await step().many([{ step: '1.50', note: 'a' }]);
		const written = await step().many([{ step: '1.5', note: 'a' }, { step: '2', note: 'b' }]);
		expect(flags(written)).toEqual(['same', 'new']);
	});
});

describe('what else Postgres compares', () => {
	test('a day as a key, as text of the key and as what the read binds', async () => {
		const day = () => repository(days, { conflictTarget: ['day'] });
		await day().many([{ day: '2027-03-12', note: 'a' }, { day: '2027-03-11', note: 'b' }]);
		const written = await day().many([{ day: '2027-03-13', note: 'c' }, { day: '2027-03-12', note: 'a' }, { day: '2027-03-11', note: 'x' }]);
		expect(flags(written)).toEqual(['new', 'same', 'changed']);
		expect(written.map(({ row }) => row.day)).toEqual(['2027-03-13', '2027-03-12', '2027-03-11']);
	});

	test('a `match:` column follows its key and is not compared', async () => {
		const page = () => repository(pages, { conflictTarget: ['code'] });
		const [a, b] = ['55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666'];
		await query(`INSERT INTO upsert_unchanged.folders VALUES ('${a}', 'inbox'), ('${b}', 'archive')`);
		await page().many([{ code: 'x', folderId: a }, { code: 'y' }]);
		const before = await versions('pages', 'code');
		expect(flags(await page().many([{ code: 'x', folderId: a }, { code: 'y' }]))).toEqual(['same', 'same']);
		expect(await versions('pages', 'code')).toEqual(before);
		const moved = await page().one({ code: 'x', folderId: b });
		expect([moved.changed, moved.row.folderKind]).toEqual([true, 'archive']);
	});
});

describe('a table may be called anything', () => {
	test('one called `keys` takes the same row again', async () => {
		const keys = () => repository(keyTable, { conflictTarget: ['code'] });
		await keys().one({ code: 'a', note: 'n' });
		expect(flags([await keys().one({ code: 'a', note: 'n' })])).toEqual(['same']);
		expect(flags(await keys().many([{ code: 'a', note: 'n' }, { code: 'b', note: 'n' }]))).toEqual(['same', 'new']);
	});
});

describe('a batch that holds a row and the row it names', () => {
	const tree = () => repository(nodes, { conflictTarget: ['code'] });
	const uuidOf = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
	const node = (n: number, code: string, parent?: number | null, over: Row = {}): Row => ({
		id: uuidOf(n),
		code,
		...(parent === undefined ? {} : { parentId: parent === null ? null : uuidOf(parent) }),
		...over,
	});
	const parents = async () =>
		Object.fromEntries((await query(`SELECT n.code, p.code AS parent FROM upsert_unchanged.nodes n LEFT JOIN upsert_unchanged.nodes p ON p.id = n.parent_id`)).map((r) => [r.code, r.parent]));

	test('the parent comes after the child, by the input, the key and the columns it names', async () => {
		const rows = [node(2, 'a', 1), node(1, 'z')];
		expect(flags(await tree().many(rows))).toEqual(['new', 'new']);
		expect(await parents()).toEqual({ a: 'z', z: null });
		expect(flags(await tree().many(rows))).toEqual(['same', 'same']);
	});

	test('three deep, in shapes that take turns', async () => {
		const rows = [node(3, 'a', 2, { note: 'n' }), node(2, 'b', 1), node(1, 'c', undefined, { note: 'n' }), node(4, 'd', 3)];
		expect((await tree().many(rows)).map(({ row }) => row.code)).toEqual(['a', 'b', 'c', 'd']);
		expect(await parents()).toEqual({ a: 'b', b: 'c', c: null, d: 'a' });
	});

	test('16,000 rows of one shape, cut in two, under the row with the last key', async () => {
		const rows = [...Array.from({ length: 16_000 }, (_, i) => node(i + 1, String(i).padStart(5, '0'), 0, { note: 'n' })), node(0, 'z', null, { note: 'n' })];
		await tree().many(rows);
		expect((await query(`SELECT count(*)::int AS n FROM upsert_unchanged.nodes WHERE parent_id IS NOT NULL`))[0].n).toBe(16_000);
	}, 60_000);

	test('rows that name each other are written as before: in one statement, and refused across two', async () => {
		await tree().many([node(1, 'a', 2), node(2, 'b', 1)]);
		expect(await parents()).toEqual({ a: 'b', b: 'a' });
		await expect(tree().many([node(3, 'c', 4), node(4, 'd', 3, { note: 'n' })])).rejects.toMatchObject({ cause: { code: '23503' } });
		expect(Object.keys(await parents())).toHaveLength(2);
	});

	test('two batches of one tree in opposite orders: no deadlock', async () => {
		// Fifty roots, each with a chain of four under it, in two shapes.
		const batch = (note: string) =>
			Array.from({ length: 250 }, (_, i) => node(i, String((i * 101) % 250).padStart(3, '0'), i % 5 === 0 ? undefined : i - 1, i % 2 === 0 ? { note } : {}));
		for (let pair = 0; pair < 20; pair++) {
			await Promise.all([tree().alone(batch(`${pair}.1`)), tree().alone(batch(`${pair}.2`).reverse())]);
		}
	}, 120_000);
});

describe('one key twice in a batch is refused, changed or not', () => {
	const refused = (rows: Row[]) => as(TENANT_A, USER, () => purchase().many(rows));
	const none = { source: 'bank', reference: 'a' };

	test.each([
		['both new', [bought('z'), bought('a'), bought('a')], false],
		['both unchanged', [bought('z'), bought('a'), bought('a')], true],
		['one unchanged and one not', [bought('z'), bought('a'), bought('a', { amount: '1' })], true],
		['both unchanged, in two statements', [bought('z'), bought('a'), { ...none, note: 'none' }], true],
		['one changed, in two statements', [bought('z'), bought('a'), { ...none, note: 'x' }], true],
	])('%s', async (_name, rows, there) => {
		if (there) await refused([bought('a')]);
		const before = await versions('purchases');
		await expect(refused(rows)).rejects.toThrow(RepeatedKeyError);
		expect(await versions('purchases')).toEqual(before);
	});
});

describe('a row the caller may not write is refused, never called unchanged, also with equal values', () => {
	/** Alone and in a batch with a row of the caller's own, which the refusal takes back. */
	const refused = async (table: string, run: (rows: Row[]) => Promise<unknown>, theirs: Row, mine: Row, error: any) => {
		const before = await versions(table);
		await expect(run([theirs])).rejects.toThrow(error);
		await expect(run([mine, theirs])).rejects.toThrow(error);
		expect(await versions(table)).toEqual(before);
	};

	test('another tenant`s', async () => {
		const household = () => repository(households, { conflictTarget: ['slug'] }, { tenantScoped: true, tenantColumn: 'id' });
		const theirs = { slug: 'a', name: 'Ash' };
		await as(TENANT_A, USER, () => household().one({ id: TENANT_A, ...theirs }));
		await as(TENANT_B, USER, () => household().one({ id: TENANT_B, slug: 'b', name: 'Birch' }));
		await refused('households', (rows) => as(TENANT_B, USER, () => household().many(rows)), theirs, { slug: 'b', name: 'Beech' }, OutOfScopeWriteError);
		await expect(as(TENANT_B, USER, () => household().one(theirs))).rejects.toThrow(OutOfScopeWriteError);
	});

	test('another person`s', async () => {
		const preference = () => repository(preferences, { conflictTarget: ['key'] }, { userTracking: true });
		await as(null, USER, () => preference().one({ key: 'theme', value: 'dark' }));
		const theirs = { key: 'theme', value: 'dark' };
		await refused('preferences', (rows) => as(null, OTHER_USER, () => preference().many(rows)), theirs, { key: 'size', value: '1' }, OutOfScopeWriteError);
		await expect(as(null, OTHER_USER, () => preference().one(theirs))).rejects.toThrow(OutOfScopeWriteError);
	});

	test('another kind`s', async () => {
		const item = () => repository(items, { conflictTarget: ['source'] }, {}, 'kind');
		await item().one({ source: 'm1', kind: 'email', note: 'hi' });
		const theirs = { source: 'm1', kind: 'call', note: 'hi' };
		await refused('items', (rows) => item().many(rows), theirs, { source: 'm2', kind: 'call', note: 'x' }, KindMismatchError);
		await expect(item().one(theirs)).rejects.toThrow(KindMismatchError);
		// Its own kind, with the same values, is unchanged.
		expect(flags([await item().one({ source: 'm1', kind: 'email', note: 'hi' })])).toEqual(['same']);
	});
});

describe('soft-deleted, and rows that are only ever added', () => {
	test('a soft-deleted match is unchanged, or changed and still deleted', async () => {
		const things = () => repository(purchases, purchaseKey, { timestamps: true, softDelete: true, tenantScoped: true, tenantColumn: 'tenantId', tenantNullable: true });
		await as(TENANT_A, USER, () => things().one(bought('a')));
		await query(`UPDATE upsert_unchanged.purchases SET deleted_at = now()`);
		const before = await versions('purchases');
		const same = await as(TENANT_A, USER, () => things().one(bought('a')));
		expect(flags([same])).toEqual(['same']);
		expect(await versions('purchases')).toEqual(before);
		const changed = await as(TENANT_A, USER, () => things().one(bought('a', { amount: '1' })));
		expect(flags([changed])).toEqual(['changed']);
		expect(changed.row.deletedAt).not.toBeNull();
	});

	test('`insert_only`: the row there is left as it is, whatever the input says', async () => {
		const entry = () => repository(entries, { conflictTarget: ['code'] }, { timestamps: true, insertOnly: 'entry' });
		await entry().one({ code: 'a', note: 'first' });
		const before = await versions('entries');
		const one = await entry().one({ code: 'a', note: 'second' });
		const [, two] = await entry().many([{ code: 'b', note: 'b' }, { code: 'a', note: 'third' }]);
		expect(flags([one, two!])).toEqual(['same', 'same']);
		expect(one.row.note).toBe('first');
		expect((await versions('entries')).filter((r) => r.code === 'a')).toEqual(before);
	});
});

describe('the row a write leaves alone stays until the read has it', () => {
	/** A delete from another connection, started between the write and the read: it has to wait for the transaction. */
	const deleteBetween = (repo: { onRead: (() => Promise<void>) | undefined }) => {
		const seen: { waited?: boolean; deleting?: Promise<unknown> } = {};
		repo.onRead = async () => {
			let done = false;
			seen.deleting = pool.query(`DELETE FROM upsert_unchanged.purchases`).then(() => (done = true));
			await new Promise((resolve) => setTimeout(resolve, 300));
			seen.waited = !done;
		};
		return seen;
	};

	test.each(['its own transaction', 'the caller`s'])('one row, in %s', async (whose) => {
		await as(TENANT_A, USER, () => purchase().one(bought('a')));
		const repo = purchase();
		const seen = deleteBetween(repo);
		const run = () =>
			whose === 'its own transaction' ? repo.one(bought('a')) : db.transaction((tx: any) => repo.one(bought('a'), tx));
		const written = (await as(TENANT_A, USER, run)) as Awaited<ReturnType<typeof repo.one>>;
		expect([seen.waited, written.changed, written.row.reference]).toEqual([true, false, 'a']);
		await seen.deleting;
		expect(await versions('purchases')).toEqual([]);
	});

	test('a batch, in its savepoint', async () => {
		await as(TENANT_A, USER, () => purchase().many([bought('a')]));
		const repo = purchase();
		const seen = deleteBetween(repo);
		const written = await as(TENANT_A, USER, () => repo.many([bought('a'), bought('b')]));
		expect([seen.waited, flags(written)]).toEqual([true, ['same', 'new']]);
		await seen.deleting;
	});
});

describe('a batch of any size, and two at once', () => {
	/** Eight values to a row: 20,000 are over twice what one statement binds. */
	const many = (n: number, over: (i: number) => Row = () => ({})) =>
		Array.from({ length: n }, (_, i) => bought(String(i).padStart(5, '0'), over(i)));
	const count = async () => (await query(`SELECT count(*)::int AS n FROM upsert_unchanged.purchases`))[0].n;

	test('20,000 rows are written whole, and read back in the caller`s order when nothing changes', async () => {
		const rows = many(20_000).reverse();
		const first = await as(TENANT_A, USER, () => purchase().many(rows));
		expect(await count()).toBe(20_000);
		const again = await as(TENANT_A, USER, () => purchase().many(rows));
		for (const written of [first, again]) expect(written.map(({ row }) => row.reference)).toEqual(rows.map((row) => row.reference));
		expect([new Set(flags(first)), new Set(flags(again))]).toEqual([new Set(['new']), new Set(['same'])]);
	}, 60_000);

	test('a failure in the last statement leaves nothing', async () => {
		// `wire` sorts after every `bank`, so the statement that fails is the last to run.
		const rows = [bought('a', { source: 'wire' }), ...many(20_000)];
		await expect(as(TENANT_A, USER, () => purchase().many(rows))).rejects.toMatchObject({ cause: { code: '23514' } });
		expect(await count()).toBe(0);
	}, 60_000);

	test.each([
		['one shape', () => ({})],
		['two shapes', (i: number) => (i % 2 === 0 ? { note: 'paid' } : {})],
	])('opposite orders, %s: no deadlock', async (_name, over) => {
		const batch = (amount: string) => many(1_000, over).map((row) => ({ ...row, amount }));
		for (let pair = 0; pair < 20; pair++) {
			const rows = batch(`${pair}.01`);
			const other = batch(`${pair}.02`).reverse();
			// In a transaction of the caller`s, so that a batch Postgres gave up is seen here and not run again (RETRY-1).
			await as(TENANT_A, USER, () => Promise.all([purchase().alone(rows), purchase().alone(other)]));
		}
	}, 120_000);
});
