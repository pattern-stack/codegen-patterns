/**
 * READ-1 (docs/specs/READ-1.md §8.2) — the generated read surface, as SQL.
 *
 * `WidgetRepository` below is written in EXACTLY the shape
 * `templates/entity/new/backend/repository.ejs.t` emits (READ-1 §2.3): every
 * read on RQBv2, its root predicate one `{ RAW: this.rootFilter(…) }`. The
 * GENERATED repository is driven against Postgres by
 * `test/scaffold/tests/read-api.test.ts` (`just test-integration`); this file
 * pins the SQL each method renders, without Docker, through a fake `pg` client
 * that records every statement and serves canned rows.
 *
 * What each test guards:
 *   - the root predicate renders on the ALIAS (`"d0"."…"`), never on the real
 *     table name — on every method, with and without options (#840);
 *   - a caller's `where` is a function of the alias too;
 *   - the root `select` names exactly the mask (+ `id` for `findByIds`, stripped);
 *   - every hop carries `hopScope`;
 *   - `findByIds`' contract: no statement for `[]`, de-duplication, input order.
 */
import { describe, expect, it } from 'bun:test';
import { defineRelations, eq, inArray, like, sql } from 'drizzle-orm';
import type { InferSelectModel, SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { BuildQueryResult, DBQueryConfig } from 'drizzle-orm';

import {
	BaseRepository,
	column,
	hasColumn,
	type BehaviorConfig,
	type ListOptions,
	type ReadOptions,
} from '../../../../runtime/base-classes/base-repository';
import {
	hopScope,
	tableScope,
} from '../../../../runtime/base-classes/scope-filters';
import { withRequester } from '../../../../runtime/base-classes/tenant-context';
import { scopedClient } from '../../../../runtime/base-classes/scoped-client';
import { BaseService, type CreateInput, type IBaseRepository, type WrittenRow } from '../../../../runtime/base-classes/base-service';
import { VERSION_OPERATIONS } from '../../../derived/api/versions';
import { IntegratedEntityService, type IIntegratedEntityRepository } from '../../../../runtime/base-classes/integrated-entity-service';

// ── the schema, as the entity templates emit one ───────────────────────────
const owners = pgTable('owners', {
	id: uuid('id').primaryKey().defaultRandom(),
	tenantId: uuid('tenant_id'),
	deletedAt: timestamp('deleted_at'),
	name: text('name').notNull(),
});

const widgets = pgTable('widgets', {
	id: uuid('id').primaryKey().defaultRandom(),
	tenantId: uuid('tenant_id'),
	deletedAt: timestamp('deleted_at'),
	ownerId: uuid('owner_id').notNull(),
	name: text('name').notNull(),
	sku: text('sku'),
});

const schema = { owners, widgets };

// ── the manifest, as `emit-manifest.ts` renders it ──────────────────────────
const OWNERS_SCOPE = tableScope(owners, {
	tenantScoped: true,
	tenantColumn: 'tenantId',
	softDelete: true,
	userTracking: false,
});
const WIDGETS_SCOPE = tableScope(widgets, {
	tenantScoped: true,
	tenantColumn: 'tenantId',
	softDelete: true,
	userTracking: false,
});

const relations = defineRelations(schema, (r) => ({
	owners: {
		widgets: r.many.widgets({
			from: r.owners.id,
			to: r.widgets.ownerId,
			where: { RAW: (t) => hopScope(t, WIDGETS_SCOPE, 'owners.widgets') },
		}),
	},
	widgets: {
		owner: r.one.owners({
			from: r.widgets.ownerId,
			to: r.owners.id,
			optional: false,
			where: { RAW: (t) => hopScope(t, OWNERS_SCOPE, 'widgets.owner') },
		}),
	},
}));
type Relations = typeof relations;
// The manifest's own conditional form (REL-2 §2.3) — a bare indexed access is TS2536.
type IncludeOf<T extends keyof Relations> =
	'with' extends keyof DBQueryConfig<'one', Relations, Relations[T]>
		? NonNullable<DBQueryConfig<'one', Relations, Relations[T]>['with']>
		: Record<string, never>;
type ColumnsOf<T extends keyof Relations> = NonNullable<
	DBQueryConfig<'many', Relations, Relations[T]>['columns']
>;
type ResultOf<
	T extends keyof Relations,
	W extends IncludeOf<T>,
	C extends ColumnsOf<T> | undefined = undefined,
> = BuildQueryResult<Relations, Relations[T], { columns: C; with: W }>;

// ── a fake pg client: records statements, serves canned rows ────────────────
interface Recorded {
	text: string;
	values: unknown[];
}
function fakeDb(rows: unknown[][] = []) {
	const statements: Recorded[] = [];
	const client = {
		query: async (cfg: { text: string }, values?: unknown[]) => {
			statements.push({ text: cfg.text, values: values ?? [] });
			return { rows, fields: [] };
		},
	};
	// The fake is structurally a `pg` client for every method drizzle calls.
	const db = drizzle({ client: client as never, relations });
	return { db, statements };
}

// ── the repository, in the generated shape ──────────────────────────────────
type Widget = InferSelectModel<typeof widgets>;
type WidgetColumns = ColumnsOf<'widgets'>;
type WidgetInclude = IncludeOf<'widgets'>;
type WidgetNoInclude = Record<string, never>;
type WidgetResult<
	W extends WidgetInclude = WidgetNoInclude,
	C extends WidgetColumns | undefined = undefined,
> = ResultOf<'widgets', W, C>;

type WidgetExtras = { shout: (t: typeof widgets) => SQL<string> };
const SHOUT: WidgetExtras = { shout: (t) => sql<string>`upper(${t.name})` };

class WidgetRepository extends BaseRepository<Widget, typeof widgets, Relations> {
	readonly table = widgets;
	protected override readonly behaviors: BehaviorConfig = {
		timestamps: false,
		softDelete: true,
		userTracking: false,
		tenantScoped: true,
		tenantColumn: 'tenantId',
	};

	constructor(db: ConstructorParameters<typeof BaseRepository<Widget, typeof widgets, Relations>>[0]) {
		super(db);
		this.requireRelationalQuery('widgets');
		this.claimGeneratedReads(WidgetRepository);
	}

	/** `list` as it was before `pageByIds`, to say what a near page still sends. */
	async listAsItWas(query: Record<string, unknown>) {
		await this.db.query.widgets.findMany({ ...query, where: { RAW: this.rootFilter() } });
	}

	/** Exposed for the review-#1 guard test. */
	order<T extends object>(rows: T[], ids: string[]): T[] {
		return this.inInputOrder(rows, ids, false);
	}

	/** Exposed for the review-#7 test. */
	activeOwner() {
		return this.activeParentFilter(owners, 'ownerId');
	}

	// A unique `queries:` finder, in the generated shape.
	async findBySku<W extends WidgetInclude = WidgetNoInclude, C extends WidgetColumns | undefined = undefined>(
		sku: string,
		opts?: ReadOptions<W, C>,
	): Promise<WidgetResult<W, C> | null> {
		const row = await this.db.query.widgets.findFirst({
			where: { RAW: this.rootFilter((t) => eq(t.sku, sku)) },
			columns: this.checkColumns<C>(opts?.columns),
			with: opts?.with,
		});
		return (row as WidgetResult<W, C> | undefined) ?? null;
	}

	override async findById<W extends WidgetInclude = WidgetNoInclude, C extends WidgetColumns | undefined = undefined>(
		id: string,
		opts?: ReadOptions<W, C>,
	): Promise<WidgetResult<W, C> | null> {
		const row = await this.db.query.widgets.findFirst({
			where: { RAW: this.rootFilter((t) => eq(t.id, id)) },
			columns: this.checkColumns<C>(opts?.columns),
			with: opts?.with,
		});
		return (row as WidgetResult<W, C> | undefined) ?? null;
	}

	override async findByIds<W extends WidgetInclude = WidgetNoInclude, C extends WidgetColumns | undefined = undefined>(
		ids: readonly string[],
		opts?: ReadOptions<W, C>,
	): Promise<Array<WidgetResult<W, C>>> {
		const unique = this.uniqueIds(ids);
		if (unique.length === 0) {
			this.assertReadScope();
			return [];
		}
		const mask = this.byIdsColumns(this.checkColumns<C>(opts?.columns));
		const rows = await this.db.query.widgets.findMany({
			where: { RAW: this.rootFilter((t) => inArray(t.id, unique)) },
			columns: mask.columns,
			with: opts?.with,
		});
		return this.inInputOrder(rows, unique, mask.stripId) as Array<WidgetResult<W, C>>;
	}

	override async list<W extends WidgetInclude = WidgetNoInclude, C extends WidgetColumns | undefined = undefined>(
		query?: ListOptions<typeof widgets> & ReadOptions<W, C> & { extras?: WidgetExtras },
	): Promise<Array<WidgetResult<W, C>>> {
		const sort = query?.sort;
		const page = this.pageByIds(query);
		const rows = await this.db.query.widgets.findMany({
			where: { RAW: this.rootFilter(page.where) },
			columns: this.checkColumns<C>(query?.columns),
			with: query?.with,
			extras: query?.extras,
			orderBy: sort === undefined || sort.length === 0 ? undefined : (t) => this.orderByOn(t, sort) ?? [],
			limit: query?.limit,
			offset: page.offset,
		});
		return rows as Array<WidgetResult<W, C>>;
	}

	async findByOwnerId<W extends WidgetInclude = WidgetNoInclude, C extends WidgetColumns | undefined = undefined>(
		id: string,
		opts?: { limit?: number } & ReadOptions<W, C>,
	): Promise<Array<WidgetResult<W, C>>> {
		const rows = await this.db.query.widgets.findMany({
			where: { RAW: this.rootFilter((t) => eq(t.ownerId, id)) },
			columns: this.checkColumns<C>(opts?.columns),
			with: opts?.with,
			orderBy: opts?.limit === undefined ? undefined : { id: 'asc' },
			limit: opts?.limit,
		});
		return rows as Array<WidgetResult<W, C>>;
	}
}

const T1 = '11111111-1111-4111-8111-111111111111';
const asT1 = <T>(fn: () => PromiseLike<T> | T) =>
	withRequester({ userId: 'u1', organizationId: null, tenantId: T1 }, fn);

/** Every way a generated read can be called, against one repository. */
const CALLS: Array<[string, (r: WidgetRepository) => Promise<unknown>]> = [
	['findById', (r) => r.findById('w1')],
	['findById + columns', (r) => r.findById('w1', { columns: { name: true } })],
	['findById + with', (r) => r.findById('w1', { with: { owner: true } })],
	['findByIds', (r) => r.findByIds(['w1', 'w2'])],
	['findByIds + columns + with', (r) => r.findByIds(['w1'], { columns: { name: true }, with: { owner: { columns: { name: true } } } })],
	['list', (r) => r.list()],
	['list + where + with', (r) => r.list({ where: (t) => like(t.name, 'a%'), with: { owner: true } })],
	['list + sort + limit + columns', (r) => r.list({ sort: [{ column: 'name', direction: 'asc' }], limit: 5, columns: { name: true } })],
	['findBySku (queries: unique)', (r) => r.findBySku('s1', { columns: { name: true }, with: { owner: true } })],
	['findByOwnerId', (r) => r.findByOwnerId('o1')],
	['findByOwnerId + with', (r) => r.findByOwnerId('o1', { with: { owner: true }, limit: 3 })],
];

describe('READ-1 §3 — every generated read renders its root on the alias, scoped', () => {
	for (const [name, call] of CALLS) {
		it(name, async () => {
			const { db, statements } = fakeDb();
			await asT1(() => call(new WidgetRepository(db)));
			expect(statements).toHaveLength(1);
			const sql = statements[0]!.text;
			// The root is aliased, and its scope renders on the alias.
			expect(sql).toContain('from "widgets" as "d0"');
			expect(sql).toContain('"d0"."deleted_at" is null');
			expect(sql).toContain('"d0"."tenant_id" = $');
			// Nothing on the statement names the real root table as a qualifier.
			expect(sql).not.toContain('"widgets".');
			expect(statements[0]!.values).toContain(T1);
		});
	}

	it('a caller `where` renders on the alias, ANDed with the scope', async () => {
		const { db, statements } = fakeDb();
		await asT1(() => new WidgetRepository(db).list({ where: (t) => like(t.name, 'a%'), with: { owner: true } }));
		expect(statements[0]!.text).toMatch(/"d0"\."name" like \$\d/);
	});

	it('every hop carries hopScope — the include and the root agree', async () => {
		const { db, statements } = fakeDb();
		await asT1(() => new WidgetRepository(db).findById('w1', { with: { owner: true } }));
		const sql = statements[0]!.text;
		expect(sql).toContain('"d1"."deleted_at" is null');
		expect(sql).toContain('"d1"."tenant_id" = $');
	});

	it('the root `select` names exactly the mask', async () => {
		const { db, statements } = fakeDb();
		await asT1(() => new WidgetRepository(db).findById('w1', { columns: { name: true, sku: true } }));
		const select = statements[0]!.text.slice(0, statements[0]!.text.indexOf(' from '));
		expect(select).toBe('select "d0"."name" as "name", "d0"."sku" as "sku"');
	});

	it('strict, no ambient context: throws before any statement is sent', async () => {
		const { db, statements } = fakeDb();
		await expect(new WidgetRepository(db).findById('w1')).rejects.toThrow(/requester context/i);
		expect(statements).toHaveLength(0);
	});

	it('a mask whose only keys are `undefined` is empty too — it throws, never selects nothing', async () => {
		const { db, statements } = fakeDb();
		await expect(
			asT1(() => new WidgetRepository(db).findById('w1', { columns: { name: undefined }, with: { owner: true } })),
		).rejects.toThrow(/WidgetRepository: an empty `columns` mask/);
		expect(statements).toHaveLength(0);
	});

	it('`undefined`-valued keys are dropped from a mask that names a column', async () => {
		const { db, statements } = fakeDb();
		await asT1(() => new WidgetRepository(db).findById('w1', { columns: { name: true, sku: undefined } }));
		expect(statements[0]!.text.slice(0, statements[0]!.text.indexOf(' from '))).toBe('select "d0"."name" as "name"');
	});

	it('an FK finder with a `limit` orders by id — a stable subset', async () => {
		const { db, statements } = fakeDb();
		await asT1(() => new WidgetRepository(db).findByOwnerId('o1', { limit: 3 }));
		expect(statements[0]!.text).toContain('order by "d0"."id" asc');
	});

	it('an empty mask throws, naming the repository', async () => {
		const { db, statements } = fakeDb();
		const runtimeMask: Record<string, true> = {};
		await expect(
			asT1(() => new WidgetRepository(db).findById('w1', { columns: runtimeMask })),
		).rejects.toThrow(/WidgetRepository: an empty `columns` mask/);
		expect(statements).toHaveLength(0);
	});
});

describe('READ-1 §2.4 — findByIds', () => {
	it('`[]` issues no statement', async () => {
		const { db, statements } = fakeDb();
		expect(await asT1(() => new WidgetRepository(db).findByIds([]))).toEqual([]);
		expect(statements).toHaveLength(0);
	});

	it('`[]` under strict with no ambient context throws, as a non-empty read would', async () => {
		const { db, statements } = fakeDb();
		await expect(new WidgetRepository(db).findByIds([])).rejects.toThrow(/requester context/i);
		expect(statements).toHaveLength(0);
	});

	it('duplicates are bound once; rows come back in INPUT order; a missing id is absent', async () => {
		// Postgres returns them in its own order — w3, w1 — and w2 does not exist.
		const { db, statements } = fakeDb([
			['w3', 'Three'],
			['w1', 'One'],
		]);
		const rows = await asT1(() =>
			new WidgetRepository(db).findByIds(['w1', 'w2', 'w1', 'w3'], { columns: { id: true, name: true } }),
		);
		expect(rows).toEqual([
			{ id: 'w1', name: 'One' },
			{ id: 'w3', name: 'Three' },
		]);
		const idParams = statements[0]!.values.filter((v) => typeof v === 'string' && v.startsWith('w'));
		expect(idParams).toEqual(['w1', 'w2', 'w3']);
	});

	it('a mask that omits `id` still orders — `id` is selected, then stripped', async () => {
		const { db, statements } = fakeDb([
			['B', 'w2'],
			['A', 'w1'],
		]);
		const rows = await asT1(() =>
			new WidgetRepository(db).findByIds(['w1', 'w2'], { columns: { name: true } }),
		);
		expect(statements[0]!.text.slice(0, statements[0]!.text.indexOf(' from '))).toBe(
			'select "d0"."name" as "name", "d0"."id" as "id"',
		);
		expect(rows).toEqual([{ name: 'A' }, { name: 'B' }]);
	});

	it('an EXCLUSION mask that excludes `id` keeps its other exclusions and still orders', async () => {
		const { db, statements } = fakeDb();
		await asT1(() =>
			new WidgetRepository(db).findByIds(['w1'], { columns: { id: false, sku: false } }),
		);
		const select = statements[0]!.text.slice(0, statements[0]!.text.indexOf(' from '));
		expect(select).toContain('"d0"."id"');
		expect(select).not.toContain('"d0"."sku"');
		expect(select).toContain('"d0"."name"');
	});
});

describe('READ-1 review — findByIds edge cases', () => {
	const UPPER = 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11';
	const LOWER = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';

	it('#1 `{ id: false }` alone: no empty mask is sent, rows come back, `id` stripped', async () => {
		const { db, statements } = fakeDb([[LOWER, 'T1', null, 'o1', 'One', null]]);
		const rows = await asT1(() => new WidgetRepository(db).findByIds([LOWER], { columns: { id: false } }));
		expect(statements[0]!.text.slice(0, statements[0]!.text.indexOf(' from '))).toContain('"d0"."id"');
		expect(rows).toEqual([{ tenantId: 'T1', deletedAt: null, ownerId: 'o1', name: 'One', sku: null }]);
	});

	it('#1 `{ id: false }` with a `with`: still selects the root (and `id`), never relations only', async () => {
		const { db, statements } = fakeDb();
		await asT1(() => new WidgetRepository(db).findByIds([LOWER], { columns: { id: false }, with: { owner: true } }));
		const select = statements[0]!.text.slice(0, statements[0]!.text.indexOf(' from '));
		expect(select).toContain('"d0"."id"');
		expect(select).toContain('"d0"."name"');
	});

	it('#1 a row without `id` THROWS instead of being dropped', () => {
		const repo = new WidgetRepository(fakeDb().db);
		expect(() => repo.order([{ name: 'x' }], ['w1'])).toThrow(/a row came back without an `id`/);
	});

	it('a row no input id claims THROWS — a spelling idKey missed is loud, not lossy', () => {
		const repo = new WidgetRepository(fakeDb().db);
		expect(() => repo.order([{ id: 'w9' }], ['w1'])).toThrow(/no input id\s+claims them/);
	});

	it('#2 an uppercase / braced / unhyphenated uuid finds its row and is read once', async () => {
		const { db, statements } = fakeDb([[LOWER, 'One']]);
		const rows = await asT1(() =>
			new WidgetRepository(db).findByIds(
				[UPPER, `{${LOWER}}`, LOWER.replace(/-/g, '')],
				{ columns: { id: true, name: true } },
			),
		);
		expect(rows).toEqual([{ id: LOWER, name: 'One' }]);
		const bound = statements[0]!.values.filter((v) => typeof v === 'string' && /a0ee/i.test(v));
		expect(bound).toEqual([UPPER]);
	});
});

describe('READ-1 review R-2 — a non-uuid key is compared as text', () => {
	const counters = pgTable('counters', { id: integer('id').primaryKey(), label: text('label') });
	class CounterRepository extends BaseRepository<InferSelectModel<typeof counters>, typeof counters, Relations> {
		readonly table = counters;
	}

	it("findByIds(['7']) finds the row the driver returns as 7, in input order", async () => {
		// Postgres coerced the '7' bind and matched; node-postgres hands back a number.
		const { db } = fakeDb([
			[9, 'nine'],
			[7, 'seven'],
		]);
		const rows = await new CounterRepository(db).findByIds(['7', '9', '7']);
		expect(rows).toEqual([
			{ id: 7, label: 'seven' },
			{ id: 9, label: 'nine' },
		]);
	});

	it("an integer key is compared as an integer — '07' is the row 7, read once with '7'", async () => {
		// Postgres parses '07' to 7, so both binds match the one row.
		const { db, statements } = fakeDb([[7, 'seven']]);
		expect(await new CounterRepository(db).findByIds(['07'])).toEqual([{ id: 7, label: 'seven' }]);
		await new CounterRepository(db).findByIds(['07', '7']);
		expect(statements[1]!.values).toEqual(['07']);
	});
});

describe('READ-1 review — a caller-supplied column key is an OWN key', () => {
	it('`toString` is not a column (it was `Object.prototype.toString`, rendered as `$1`)', () => {
		expect(hasColumn(widgets, 'name')).toBe(true);
		expect(hasColumn(widgets, 'toString')).toBe(false);
		expect(hasColumn(widgets, 'constructor')).toBe(false);
		expect(() => column(widgets, 'toString', 'WidgetRepository')).toThrow(
			"WidgetRepository: table has no column 'toString'",
		);
	});

	it('a sort on a prototype name throws instead of being silently ignored', async () => {
		const { db, statements } = fakeDb();
		await expect(
			asT1(() => new WidgetRepository(db).list({ sort: [{ column: 'toString', direction: 'asc' }] })),
		).rejects.toThrow("table has no column 'toString'");
		expect(statements).toHaveLength(0);
	});
});

describe('READ-1 review #7 — activeParentFilter renders on the handle it is given', () => {
	it('correlates the EXISTS on the alias, never the real root name', async () => {
		const { db, statements } = fakeDb();
		const repo = new WidgetRepository(db);
		await asT1(() => repo.list({ where: repo.activeOwner() }));
		expect(statements[0]!.text).toContain('p.id = "d0"."owner_id"');
		expect(statements[0]!.text).not.toContain('"widgets".');
	});
});

describe('a far page costs its own rows: the ids are picked first (`pageByIds`)', () => {
	const ASKS: Array<[string, Parameters<WidgetRepository['list']>[0]]> = [
		['with', { with: { owner: true } }],
		['extras', { extras: SHOUT }],
	];
	const list = async (query: Parameters<WidgetRepository['list']>[0], scoped = false) => {
		const { db, statements } = fakeDb();
		const client = scoped ? scopedClient(db, { widgets: WIDGETS_SCOPE, owners: OWNERS_SCOPE }) : db;
		await asT1(() => new WidgetRepository(client).list(query));
		expect(statements).toHaveLength(1);
		return statements[0]!;
	};
	/** The outer statement and its `id in (…)` subquery, apart. */
	const split = (sql: string) => {
		const found = /"d0"\."id" in \((select "id" from "widgets" "page_ids" .*? offset \$\d+)\)/.exec(sql);
		if (!found) throw new Error(`no page of ids in: ${sql}`);
		return { inner: found[1]!, outer: sql.replace(found[1]!, '') };
	};

	for (const [asked, extra] of ASKS) {
		for (const scoped of [false, true]) {
			it(`${asked}${scoped ? ', on the scoped client' : ''}: the outer read has no OFFSET, the inner one only the id, both the filter and the scope`, async () => {
				const sent = await list(
					{ ...extra, where: (t) => like(t.name, 'a%'), sort: [{ column: 'name', direction: 'asc' }], limit: 5, offset: 10 },
					scoped,
				);
				const { inner, outer } = split(sent.text);
				expect(outer).not.toContain(' offset ');
				expect(outer).toMatch(/order by "d0"\."name" asc limit \$\d+/);
				expect(outer).toContain('"d0"."name" like $');
				expect(outer).toContain('"d0"."deleted_at" is null');
				expect(outer).toContain('"d0"."tenant_id" = $');
				// Nothing of the fields or the joined rows is worked out for a row the subquery skips.
				expect(inner.startsWith('select "id" from ')).toBe(true);
				expect(inner).not.toContain('upper(');
				expect(inner).not.toContain('lateral');
				expect(inner).toContain('"page_ids"."name" like $');
				expect(inner).toContain('"page_ids"."deleted_at" is null');
				expect(inner).toContain('"page_ids"."tenant_id" = $');
				expect(inner).toMatch(/order by "page_ids"\."name" asc limit \$\d+ offset \$\d+$/);
				expect(sent.values).toContain(10);
			});
		}
	}

	it('an offset with no limit is picked the same way', async () => {
		const sent = await list({ extras: SHOUT, offset: 10 });
		const { inner, outer } = split(sent.text);
		expect(inner).not.toContain(' limit ');
		expect(outer).not.toContain(' limit ');
		expect(outer).not.toContain(' offset ');
	});

	it('without an offset, or with nothing asked, the statement is what it was', async () => {
		for (const query of [
			{ with: { owner: true }, limit: 5 },
			{ with: { owner: true }, limit: 5, offset: 0 },
			{ extras: SHOUT, limit: 5 },
			{ extras: SHOUT, offset: 0 },
			{ limit: 5, offset: 10 },
			{ offset: 10 },
		]) {
			const { db, statements } = fakeDb();
			await asT1(() => new WidgetRepository(db).listAsItWas(query));
			expect(await list(query)).toEqual(statements[0]!);
		}
	});
});

describe('READ-1 review #8a — a client without the relations manifest fails at construction', () => {
	it('names the cause', () => {
		const bare = drizzle({ client: { query: async () => ({ rows: [] }) } as never });
		expect(() => new WidgetRepository(bare as never)).toThrow(
			/no relational query for 'widgets'.*drizzle\(\{ client, relations \}\)/,
		);
	});
});

// ── READ-1 §3.4: a base or mixin override of a generated read is LOUD ────────
type WidgetDb = ConstructorParameters<typeof BaseRepository<Widget, typeof widgets, Relations>>[0];

/** A project's own pattern base class that overrides `findById`. */
abstract class AuditedWidgetBase extends BaseRepository<Widget, typeof widgets, Relations> {
	readonly audited: string[] = [];
	override async findById(id: string): Promise<Widget | null> {
		this.audited.push(id);
		return super.findById(id);
	}
}

/** A capability mixin (ADR-041 shape) that overrides `list`, and one that overrides only `count`. */
type RepoCtor = abstract new (...args: any[]) => BaseRepository<Widget, typeof widgets, Relations>;
function WithCachedList<TBase extends RepoCtor>(Base: TBase) {
	abstract class CachedList extends Base {
		override async list(): Promise<Widget[]> {
			return [];
		}
	}
	return CachedList;
}
function WithCountedReads<TBase extends RepoCtor>(Base: TBase) {
	abstract class CountedReads extends Base {
		counted = 0;
		override async count(where?: Parameters<BaseRepository<Widget, typeof widgets, Relations>['count']>[0]) {
			this.counted++;
			return super.count(where);
		}
	}
	return CountedReads;
}

/** The generated shape over each: it defines `findById` / `list` itself and claims them. */
class OverAuditedBase extends AuditedWidgetBase {
	readonly table = widgets;
	constructor(db: WidgetDb) {
		super(db);
		this.claimGeneratedReads(OverAuditedBase);
	}
	override async findById(id: string): Promise<Widget | null> {
		return (await this.db.query.widgets.findFirst({ where: { RAW: this.rootFilter((t) => eq(t.id, id)) } })) ?? null;
	}
}
class OverCachedList extends WithCachedList(BaseRepository<Widget, typeof widgets, Relations>) {
	readonly table = widgets;
	constructor(db: WidgetDb) {
		super(db);
		this.claimGeneratedReads(OverCachedList);
	}
	override async list(): Promise<Widget[]> {
		return this.db.query.widgets.findMany({ where: { RAW: this.rootFilter() } });
	}
}
class OverCountedReads extends WithCountedReads(BaseRepository<Widget, typeof widgets, Relations>) {
	readonly table = widgets;
	constructor(db: WidgetDb) {
		super(db);
		this.claimGeneratedReads(OverCountedReads);
	}
}
/** A project SUBCLASS of the generated class — its override runs, so it is not refused. */
class CustomWidgetRepository extends WidgetRepository {
	override async findById(id: string): Promise<Widget | null> {
		return id === 'custom' ? null : super.findById(id);
	}
}

/** The same rule on the service: a pattern's service base overriding `findById`. */
abstract class CachedServiceBase extends BaseService<WidgetRepository, Widget> {
	override findById(id: string): Promise<Widget | null> {
		return this.repository.findById(id);
	}
}
class OverCachedService extends CachedServiceBase {
	constructor(repository: WidgetRepository) {
		super(repository);
		this.claimGeneratedReads(OverCachedService, ['get', 'page'], 'widget.read');
	}
	protected override requireRead(): void {
		this.access.require('widget.read');
	}
}
class PlainWidgetService extends BaseService<WidgetRepository, Widget> {
	constructor(repository: WidgetRepository) {
		super(repository);
		this.claimGeneratedReads(PlainWidgetService, ['get', 'page'], 'widget.read');
	}
	protected override requireRead(): void {
		this.access.require('widget.read');
	}
}
/** A pattern's service base with its own `get`, which the generated service defines (LAYER-2). */
abstract class KeyedServiceBase extends BaseService<WidgetRepository, Widget> {
	async get(key: string): Promise<string> {
		return key;
	}
}
class OverKeyedService extends KeyedServiceBase {
	constructor(repository: WidgetRepository) {
		super(repository);
		this.claimGeneratedReads(OverKeyedService, ['get', 'page'], 'widget.read');
	}
	protected override requireRead(): void {
		this.access.require('widget.read');
	}
}
/** A pattern's service base with its own `search`, under a service that has none, and under one that does. */
abstract class FullTextServiceBase extends BaseService<WidgetRepository, Widget> {
	async search(term: string): Promise<string> {
		return term;
	}
}
class OverFullTextService extends FullTextServiceBase {
	constructor(repository: WidgetRepository, apiReads: string[]) {
		super(repository);
		this.claimGeneratedReads(OverFullTextService, apiReads, 'widget.read');
	}
	protected override requireRead(): void {
		this.access.require('widget.read');
	}
}
/** A pattern's service base with its own `count`, which the generated `page` never reads. */
abstract class EstimatedCountBase extends BaseService<WidgetRepository, Widget> {
	override count(): Promise<number> {
		return Promise.resolve(0);
	}
}
class OverEstimatedCount extends EstimatedCountBase {
	constructor(repository: WidgetRepository) {
		super(repository);
		this.claimGeneratedReads(OverEstimatedCount, ['get', 'page'], 'widget.read');
	}
	protected override requireRead(): void {
		this.access.require('widget.read');
	}
}

/** The generated shape, with its writes off, over an app's service base. */
const generatedOver = (Base: abstract new (repository: WidgetRepository) => BaseService<WidgetRepository, Widget>) =>
	class OverAppBase extends Base {
		constructor(repository: WidgetRepository) {
			super(repository);
			this.claimGeneratedReads(OverAppBase, ['get', 'page'], 'widget.read');
		}
		protected override requireRead(): void {
			this.access.require('widget.read');
		}
	};
/** An app's service base with `name` as a method, and one with it as a field, which is on no prototype. */
const asMethod = (name: string) => {
	abstract class AppBase extends BaseService<WidgetRepository, Widget> {
		async [name](_actorId: string, input: Partial<Widget>): Promise<unknown> {
			return this.repository.create(input);
		}
	}
	return AppBase;
};
const asField = (name: string) => {
	abstract class AppBase extends BaseService<WidgetRepository, Widget> {
		[name] = async (input: Partial<Widget>): Promise<unknown> => this.repository.create(input);
	}
	return AppBase;
};
/** One that wraps the write's body, as the refusal says to. */
abstract class StampedBase<TRepo extends IBaseRepository<TEntity>, TEntity> extends BaseService<TRepo, TEntity> {
	stamped = 0;
	protected override createRow(input: CreateInput<TRepo>, tx?: unknown): Promise<WrittenRow<TRepo>> {
		this.stamped++;
		return super.createRow(input, tx);
	}
}
class OverStamped extends StampedBase<WidgetRepository, Widget> {
	constructor(repository: WidgetRepository) {
		super(repository);
		this.claimGeneratedReads(OverStamped, ['get', 'page'], 'widget.read');
	}
	protected override requireRead(): void {
		this.access.require('widget.read');
	}
	create(input: Partial<Widget>): Promise<Widget> {
		return this.createRow(input);
	}
}

describe('READ-1 §3.4 — a base-class or mixin override of a generated read is refused at construction', () => {
	it('a pattern base class overriding `findById`: construction throws, naming the method and the class', () => {
		const { db } = fakeDb();
		expect(() => new OverAuditedBase(db)).toThrow(
			/OverAuditedBase: AuditedWidgetBase\.findById overrides a read the generated OverAuditedBase defines itself, so it would never run/,
		);
	});

	it('a capability mixin overriding `list`: construction throws, naming the mixin', () => {
		const { db } = fakeDb();
		expect(() => new OverCachedList(db)).toThrow(/CachedList\.list overrides a read/);
	});

	it('a mixin overriding only `count` is fine — the generated `count` calls `super`, so it runs', async () => {
		const { db } = fakeDb([[3]]);
		const repo = new OverCountedReads(db);
		await withRequester({ userId: 'u1', organizationId: null, tenantId: '11111111-1111-4111-8111-111111111111' }, () =>
			repo.count(),
		);
		expect(repo.counted).toBe(1);
	});

	it('the generated shape over the plain base constructs; a SUBCLASS of it may override (its override runs)', async () => {
		const { db, statements } = fakeDb();
		expect(() => new WidgetRepository(db)).not.toThrow();
		const custom = new CustomWidgetRepository(db);
		expect(await custom.findById('custom')).toBeNull();
		expect(statements).toHaveLength(0);
	});

	it('the service: a service base overriding `findById` throws; the plain base constructs', () => {
		const repo = new WidgetRepository(fakeDb().db);
		expect(() => new OverCachedService(repo)).toThrow(
			/OverCachedService: CachedServiceBase\.findById overrides a read the generated OverCachedService defines itself/,
		);
		expect(() => new PlainWidgetService(repo)).not.toThrow();
	});

	it('a service generated by an older codegen says to generate again, before it serves anything', () => {
		class OlderService extends BaseService<WidgetRepository, Widget> {
			constructor(repository: WidgetRepository) {
				super(repository);
				(this.claimGeneratedReads as (owner: unknown) => void)(OlderService);
			}
		}
		expect(() => new OlderService(new WidgetRepository(fakeDb().db))).toThrow(
			/^OlderService: this app's generated code is from an older codegen.*`codegen entity new --all`/,
		);
	});

	it('the service: a service base with a method named like an API read throws, naming it (LAYER-2)', () => {
		const repo = new WidgetRepository(fakeDb().db);
		expect(() => new OverKeyedService(repo)).toThrow(
			/OverKeyedService: KeyedServiceBase\.get overrides a read the generated OverKeyedService defines itself.*findById \/ findByIds \/ list \/ get \/ page own those names/,
		);
		// `search` is claimed only by a service that has one.
		expect(() => new OverFullTextService(repo, ['get', 'page', 'search'])).toThrow(/FullTextServiceBase\.search overrides a read/);
		expect(() => new OverFullTextService(repo, ['get', 'page'])).not.toThrow();
	});

	// `OverAppBase` declares none of these, as a service with its writes off doesn't: the base holds the names itself.
	for (const [name, instead] of [
		['create', 'override `createRow` instead'],
		['update', 'override `updateRow` instead'],
		['delete', 'override `deleteRow` instead'],
		['upsertByNaturalKey', "over `this.writing(…)` and the repository's `upsertByNaturalKey`"],
	] as const) {
		it(`the service: a service base with its own \`${name}\` throws, as a method or as a field, and says what to do (LAYER-3b)`, () => {
			const repo = new WidgetRepository(fakeDb().db);
			const message = (Base: ReturnType<typeof asMethod>) => {
				try {
					new (generatedOver(Base))(repo);
				} catch (err) {
					return (err as Error).message;
				}
				return 'constructed';
			};
			expect(message(asMethod(name))).toStartWith(`OverAppBase: AppBase.${name} is a write, and a generated service declares its own`);
			expect(message(asField(name))).toStartWith(`OverAppBase: the field \`${name}\` on one of its base classes is a write`);
			for (const Base of [asMethod(name), asField(name)]) expect(message(Base)).toContain(instead);
		});
	}

	it('a read the service has from the library, replaced by a base, is refused: a method or a field (ACCESS-2c-2)', () => {
		const repo = new WidgetRepository(fakeDb().db);
		const what = 'replaces a read that asks for widget.read. Give yours its own name and start it with this.requireRead(), or override it on a subclass of OverAppBase.';
		expect(() => new (generatedOver(asMethod('exists')))(repo)).toThrow(`OverAppBase: AppBase.exists ${what}`);
		expect(() => new (generatedOver(asField('exists')))(repo)).toThrow(`OverAppBase: the field \`exists\` on one of its base classes ${what}`);
		// Under its own name it is the app's to guard, and `assertEveryMethodAsks` finds the one that doesn't.
		expect(() => new (generatedOver(asMethod('findByColour')))(repo)).not.toThrow();
		expect(() => new (generatedOver(asField('findByColour')))(repo)).not.toThrow();
	});

	it('which reads those are is asked of the classes: a base over a library family can replace none of its finders, whatever its pattern says', () => {
		const repo = new WidgetRepository(fakeDb().db);
		const over = (Base: abstract new (repository: never) => object) =>
			class OverFamily extends (Base as unknown as abstract new (repository: WidgetRepository) => BaseService<WidgetRepository, Widget>) {
				constructor(repository: WidgetRepository) {
					super(repository);
					this.claimGeneratedReads(OverFamily, ['get', 'page'], 'widget.read');
				}
				protected override requireRead(): void {
					this.access.require('widget.read');
				}
				async publish(): Promise<void> {
					this.access.require('widget.update');
				}
			};
		abstract class CrmBase extends IntegratedEntityService<IIntegratedEntityRepository<Widget>, Widget> {
			override async findByExternalId(): Promise<Widget | null> {
				return null;
			}
		}
		expect(() => new (over(CrmBase))(repo)).toThrow('OverFamily: CrmBase.findByExternalId replaces a read that asks for widget.read.');
		abstract class CrmField extends IntegratedEntityService<IIntegratedEntityRepository<Widget>, Widget> {
			override findByExternalId = async (): Promise<Widget | null> => null;
		}
		expect(() => new (over(CrmField))(repo)).toThrow('OverFamily: the field `findByExternalId` on one of its base classes replaces a read that asks for widget.read.');
		expect(() => new (over(IntegratedEntityService))(repo)).not.toThrow();
		// And a field can hide none of the generated methods, those the entity's YAML gives it among them.
		abstract class Hiding extends IntegratedEntityService<IIntegratedEntityRepository<Widget>, Widget> {
			publish = async (): Promise<void> => {};
		}
		expect(() => new (over(Hiding))(repo)).toThrow("OverFamily: a base class has `publish` as a field, which hides the generated OverFamily's own");
	});

	it('a base that has `requireRead` as a field is refused: it would hide what the generated service asks for', () => {
		const repo = new WidgetRepository(fakeDb().db);
		expect(() => new (generatedOver(asField('requireRead')))(repo)).toThrow('OverAppBase: a base class has `requireRead` as a field, which hides the generated OverAppBase\'s own and what it asks for.');
		// As a method it is what the base's own reads ask when nothing is generated over it, and the generated one wins.
		expect(() => new (generatedOver(asMethod('requireRead')))(repo)).not.toThrow();
	});

	it("a service generated before services asked doesn't start, and says what to run", () => {
		const Old = class OldService extends (BaseService as unknown as new (repository: WidgetRepository) => object) {};
		expect(() => new Old(new WidgetRepository(fakeDb().db))).toThrow(
			/^OldService: this app's generated code is from an older codegen, and this version can't run it\. Run `codegen entity new --all`.*\(A service written by hand: give it `requireRead\(\)`, which asks for the permission its reads need\.\)$/,
		);
	});

	it("a version's service: a base with an operation of its own throws, as a method or as a field; elsewhere the names are free (LAYER-3b)", () => {
		const repo = new WidgetRepository(fakeDb().db);
		// As generated for a version, with its writes on or off: the names come from the repository's operations.
		const versionOver = (Base: ReturnType<typeof asMethod>) =>
			class OverVersionBase extends Base {
				constructor(repository: WidgetRepository) {
					super(repository);
					this.claimGeneratedReads(OverVersionBase, ['get', 'page'], 'widget.read');
					this.claimVersionOperations(OverVersionBase, VERSION_OPERATIONS.map((o) => o.name));
				}
				protected override requireRead(): void {
					this.access.require('widget.read');
				}
			};
		for (const { name } of VERSION_OPERATIONS) {
			expect(() => new (versionOver(asMethod(name)))(repo)).toThrow(`OverVersionBase: AppBase.${name} is named like an operation on a version`);
			expect(() => new (versionOver(asField(name)))(repo)).toThrow(`the field \`${name}\` on one of its base classes is named like an operation on a version`);
			expect(() => new (versionOver(asMethod(name)))(repo)).toThrow(`over the repository's \`${name}\``);
			for (const Base of [asMethod(name), asField(name)]) expect(() => new (generatedOver(Base))(repo)).not.toThrow();
		}
	});

	it('a read or `count` written as a field on a base class is refused too, on the service and the repository', () => {
		const repo = new WidgetRepository(fakeDb().db);
		for (const name of ['findById', 'findByIds', 'list', 'get', 'page']) {
			expect(() => new (generatedOver(asField(name)))(repo)).toThrow(`the field \`${name}\` on one of its base classes overrides a read`);
		}
		expect(() => new (generatedOver(asField('count')))(repo)).toThrow("the field `count` on one of its base classes would not decide a page's total");
		abstract class FieldRepositoryBase extends BaseRepository<Widget, typeof widgets, Relations> {
			override findById = async () => null;
		}
		class OverFieldRepository extends FieldRepositoryBase {
			readonly table = widgets;
			constructor(db: WidgetDb) {
				super(db);
				this.claimGeneratedReads(OverFieldRepository);
			}
		}
		expect(() => new OverFieldRepository(fakeDb().db)).toThrow('OverFieldRepository: the field `findById` on one of its base classes overrides a read');
	});

	it('a project SUBCLASS of the generated service may have a field of any name: it comes after the check', () => {
		class Custom extends PlainWidgetService {
			create = async (): Promise<null> => null;
		}
		expect(() => new Custom(new WidgetRepository(fakeDb().db))).not.toThrow();
	});

	it('the service: a service base that wraps `createRow` constructs, and its wrapper runs', async () => {
		const { db } = fakeDb([['w1', 'n', 's', null, T1, 'o1']]);
		const service = new OverStamped(new WidgetRepository(db));
		await asT1(() => service.create({ name: 'n' })).catch(() => undefined);
		expect(service.stamped).toBe(1);
	});

	it("the service: a service base overriding `count` throws, naming the repository as its place: `page` counts there", () => {
		const repo = new WidgetRepository(fakeDb().db);
		expect(() => new OverEstimatedCount(repo)).toThrow(
			/OverEstimatedCount: EstimatedCountBase\.count would not decide a page's total.*Override `count` on the pattern's repository base instead/,
		);
	});
});

describe('READ-1 §6 — withRequester awaits a lazy thenable INSIDE the context', () => {
	it('a thenable whose `.then` reads the context sees it', async () => {
		const { tryGetRequester } = await import('../../../../runtime/base-classes/tenant-context');
		// Reads the context only when `.then` is called — the shape of a Drizzle builder.
		const lazy: PromiseLike<string | undefined> = {
			then(onfulfilled) {
				const seen = tryGetRequester()?.tenantId ?? undefined;
				return Promise.resolve(onfulfilled ? onfulfilled(seen) : seen) as never;
			},
		};
		expect(await asT1(() => lazy)).toBe(T1);
	});

	it('a Drizzle query returned UN-awaited still builds inside the context (strict hop)', async () => {
		const { db, statements } = fakeDb();
		// Returning the builder, not awaiting it: the hop's `hopScope` reads the
		// ALS when the statement is BUILT, which used to be after the context
		// had exited — `No requester context active`.
		await asT1(() => db.query.widgets.findMany({ with: { owner: true } }));
		expect(statements[0]!.text).toContain('"d1"."tenant_id" = $');
	});
});
