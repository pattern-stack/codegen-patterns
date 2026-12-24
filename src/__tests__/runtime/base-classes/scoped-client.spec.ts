/**
 * SCOPE-1 (docs/specs/SCOPE-1.md, #844): the scoped Drizzle client, as SQL.
 *
 * Real statements from real Drizzle through a fake `pg` client that records them,
 * so no Docker. The rows are `test/scaffold/tests/scoped-client.test.ts`; the types
 * are `test/smoke/fixtures/crm-usage/read-api.type-test.ts`, which a gate compiles
 * (nothing type-checks this file).
 *
 * `OrderRepository` and `LineRepository` send the shape
 * `templates/entity/new/backend/repository.ejs.t` emits: `{ RAW: this.rootFilter(…) }`.
 */
import { AsyncResource } from 'node:async_hooks';
import { describe, expect, it } from 'bun:test';
import { defineRelations, eq, or, sql, type SQL } from 'drizzle-orm';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
	alias,
	PgDialect,
	pgSchema,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uuid,
	withReplicas,
	type PgTable,
} from 'drizzle-orm/pg-core';

import { BaseRepository, type BehaviorConfig } from '../../../../runtime/base-classes/base-repository';
import {
	hopScope,
	scopeSql,
	tableScope,
	UNSCOPED,
	type ScopeConfig,
} from '../../../../runtime/base-classes/scope-filters';
import { scopedClient, unscopedClient } from '../../../../runtime/base-classes/scoped-client';
import { withAllTenants, withRequester, withTenantScope } from '../../../../runtime/base-classes/tenant-context';

// ── the schema, as the entity templates emit one ───────────────────────────
const orders = pgTable('orders', {
	id: uuid('id').primaryKey().defaultRandom(),
	tenantId: uuid('tenant_id').notNull(),
	regionId: uuid('region_id'),
	userId: uuid('user_id'),
	parentId: uuid('parent_id'),
	deletedAt: timestamp('deleted_at'),
	status: text('status').notNull(),
});
const orderLines = pgTable('order_lines', {
	id: uuid('id').primaryKey().defaultRandom(),
	tenantId: uuid('tenant_id').notNull(),
	orderId: uuid('order_id').notNull(),
	label: text('label').notNull(),
});
const tags = pgTable('tags', { id: uuid('id').primaryKey().defaultRandom(), name: text('name').notNull() });
/** A link: its scope is its two ends', of which `tags` has none to add. */
const orderTags = pgTable(
	'order_tags',
	{ orderId: uuid('order_id').notNull(), tagId: uuid('tag_id').notNull(), note: text('note') },
	(t) => [primaryKey({ columns: [t.orderId, t.tagId] })],
);
/** A table an app added to `relations` itself, with no entry in SCOPES. */
const auditNotes = pgTable('audit_notes', { id: uuid('id').primaryKey().defaultRandom(), note: text('note') });
/** No scope of its own, and every column `tags` has: it fits where a type asks for "a table with these columns". */
const customers = pgTable('customers', {
	id: uuid('id').primaryKey().defaultRandom(),
	name: text('name').notNull(),
	tenantId: uuid('tenant_id').notNull(),
});
const billingTags = pgSchema('billing').table('tags', {
	id: uuid('id').primaryKey().defaultRandom(),
	name: text('name').notNull(),
});
const schema = { orders, order_lines: orderLines, tags, orderTags, auditNotes };

// ── the manifest, as `emit-manifest.ts` renders it ──────────────────────────
const ORDERS_SCOPE = tableScope(orders, {
	tenantScoped: true,
	tenantColumn: 'tenantId',
	softDelete: true,
	userTracking: true,
});
const ORDER_LINES_SCOPE = tableScope(orderLines, {
	tenantScoped: true,
	tenantColumn: 'tenantId',
	softDelete: false,
	userTracking: false,
	ownerScope: {
		table: orders,
		key: 'orderId',
		scope: { tenantScoped: false, softDelete: true, userTracking: true },
	},
});
const ORDER_TAGS_SCOPE = tableScope(orderTags, {
	tenantScoped: false,
	softDelete: false,
	userTracking: false,
	ends: [{ table: orders, key: 'orderId', scope: ORDERS_SCOPE }],
});
const SCOPES = {
	orders: ORDERS_SCOPE,
	order_lines: ORDER_LINES_SCOPE,
	tags: tableScope(tags, UNSCOPED),
	orderTags: ORDER_TAGS_SCOPE,
};
const inScope = { orders: scopeSql(SCOPES.orders), tags: scopeSql(SCOPES.tags), orderTags: scopeSql(SCOPES.orderTags) };

const relations = defineRelations(schema, (r) => ({
	orders: {
		lines: r.many.order_lines({
			from: r.orders.id,
			to: r.order_lines.orderId,
			where: { RAW: (t) => hopScope(t, ORDER_LINES_SCOPE, 'orders.lines') },
		}),
		parent: r.one.orders({
			from: r.orders.parentId,
			to: r.orders.id,
			where: { RAW: (t) => hopScope(t, ORDERS_SCOPE, 'orders.parent') },
		}),
	},
	tags: {
		orderTags: r.many.orderTags({
			from: r.tags.id,
			to: r.orderTags.tagId,
			where: { RAW: (t) => hopScope(t, ORDER_TAGS_SCOPE, 'tags.orderTags') },
		}),
	},
}));
type Relations = typeof relations;

// ── a fake pg client: records statements, serves no rows ────────────────────
interface Statement {
	text: string;
	values: unknown[];
}
function rawDb(label = 'primary', log: Array<Statement & { on: string }> = []) {
	const client = {
		query: async (cfg: { text: string }, values?: unknown[]) => {
			log.push({ text: cfg.text, values: values ?? [], on: label });
			return { rows: [], fields: [] };
		},
	};
	return { db: drizzle({ client: client as never, relations }), log };
}
function clients() {
	const { db: raw, log } = rawDb();
	return { raw, db: scopedClient(raw, SCOPES), log };
}

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const asA = <T>(fn: () => PromiseLike<T> | T) => withRequester({ userId: USER, tenantId: A }, fn);

/** Everything after the root's FROM: its joins, then its WHERE. */
const afterFrom = (text: string) => text.slice(text.lastIndexOf(' as "d0"'));
const times = (text: string, pattern: string) => text.split(pattern).length - 1;
const render = (s: SQL) => new PgDialect().sqlToQuery(s).sql;

/** Each guard of the orders scope on the root, counted. */
const guards = (text: string, handle = '"d0"') => ({
	softDelete: times(text, `${handle}."deleted_at" is null`),
	user: times(text, `${handle}."user_id" = `),
	tenant: times(text, `${handle}."tenant_id" = `),
});
const ONCE = { softDelete: 1, user: 1, tenant: 1 };

// ── repositories ────────────────────────────────────────────────────────────
type Db = ConstructorParameters<typeof BaseRepository<unknown, typeof orders, Relations>>[0];

class OrderRepository extends BaseRepository<unknown, typeof orders, Relations> {
	readonly table = orders;
	protected override readonly behaviors: BehaviorConfig = {
		timestamps: false,
		softDelete: true,
		userTracking: true,
		tenantScoped: true,
		tenantColumn: 'tenantId',
	};
	constructor(db: Db) {
		super(db);
		this.requireRelationalQuery('orders');
	}
	open() {
		return this.db.query.orders.findMany({ where: { RAW: this.rootFilter((t) => eq(t.status, 'open')) } });
	}
	/** The repository's scope as a value, for a filter that puts it somewhere of its own. */
	scopeOn(t: PgTable) {
		return this.scopeAndOn(t, undefined, { softDelete: true });
	}
	openOrInScope() {
		return this.db.query.orders.findMany({ where: { RAW: (t) => or(eq(t.status, 'open'), this.scopeOn(t))! } });
	}
}

class LineRepository extends BaseRepository<unknown, typeof orderLines, Relations> {
	readonly table = orderLines;
	// A part's `ownerScope` is read from the manifest, as the template prints it.
	protected override readonly behaviors: BehaviorConfig = {
		timestamps: false,
		softDelete: false,
		userTracking: false,
		tenantScoped: true,
		tenantColumn: 'tenantId',
		ownerScope: ORDER_LINES_SCOPE.ownerScope,
	};
	byLabel(label: string) {
		return this.db.query.order_lines.findMany({ where: { RAW: this.rootFilter((t) => eq(t.label, label)) } });
	}
}

/** A link's repository, as the junction template prints one: every axis off but its ends, read from the manifest. */
class OrderTagRepository extends BaseRepository<unknown, typeof orderTags, Relations> {
	readonly table = orderTags;
	protected override readonly behaviors: BehaviorConfig = {
		timestamps: false,
		softDelete: false,
		userTracking: false,
		tenantScoped: false,
		ends: SCOPES.orderTags.ends,
	};
	byTag(id: string) {
		return this.db.query.orderTags.findMany({ where: { RAW: this.rootFilter((t) => eq(t.tagId, id)) } });
	}
}

const LINK_END = 'exists (select 1 from "orders" where';

describe('a read written by hand carries its table\'s scope at the root', () => {
	it('with no where, and through findFirst', async () => {
		const { db, log } = clients();
		await asA(() => db.query.orders.findMany());
		await asA(() => db.query.orders.findFirst());
		expect(log.map((s) => guards(s.text))).toEqual([ONCE, ONCE]);
		for (const s of log) expect(s.values.slice(0, 2)).toEqual([USER, A]);
	});

	it('keeps the caller\'s where, and ANDs the scope beside it', async () => {
		const { db, log } = clients();
		await asA(() => db.query.orders.findMany({ where: { status: 'open' } }));
		await asA(() => db.query.orders.findMany({ where: { RAW: (t) => eq(t.status, 'open') } }));
		for (const s of log) {
			expect(guards(s.text)).toEqual(ONCE);
			expect(afterFrom(s.text)).toMatch(/^ as "d0" where \(\(?"d0"\."status" = \$1\)? and /);
			expect(s.values).toEqual(['open', USER, A]);
		}
	});

	it('a where that is there and undefined is refused, on a scoped table and on one with no scope', async () => {
		const { db, log } = clients();
		const read = (table: 'orders' | 'tags', find: 'findMany' | 'findFirst') => async () => await asA(() => db.query[table][find]({ where: undefined }));
		for (const table of ['orders', 'tags'] as const) {
			await expect(read(table, 'findMany')()).rejects.toThrow("Unexpected 'undefined'");
			await expect(read(table, 'findFirst')()).rejects.toThrow("Unexpected 'undefined'");
		}
		expect(log).toEqual([]);
	});

	it('a caller\'s OR stays inside its own brackets, in either form', async () => {
		const { db, log } = clients();
		await asA(() => db.query.orders.findMany({ where: { OR: [{ status: 'open' }, { tenantId: B }] } }));
		await asA(() => db.query.orders.findMany({ where: { RAW: () => sql`1 = 1 or 2 = 2` } }));
		expect(afterFrom(log[0]!.text)).toMatch(/^ as "d0" where \(\(+"d0"\."status" = \$1\) or \("d0"\."tenant_id" = \$2\)+ and \(/);
		expect(afterFrom(log[1]!.text)).toMatch(/^ as "d0" where \(\(1 = 1 or 2 = 2\) and \(/);
	});

	it('a part carries its owner\'s scope, and an unscoped table\'s read is untouched', async () => {
		const { db, log } = clients();
		await asA(() => db.query.order_lines.findMany());
		await db.query.tags.findMany({ where: { name: 'x' } });
		expect(log[0]!.text).toContain('exists (select 1 from "orders" where');
		expect(afterFrom(log[1]!.text)).toBe(' as "d0" where "d0"."name" = $1');
	});

	it('a link carries its ends\' scopes: at the root, and through an end that has none', async () => {
		const { db, log } = clients();
		await asA(() => db.query.orderTags.findMany());
		await asA(() => db.query.tags.findMany({ with: { orderTags: true } }));
		for (const s of log) {
			expect(times(s.text, LINK_END)).toBe(1);
			expect(s.values).toEqual([USER, A]);
		}
		expect(log[0]!.text).toContain('"orders"."id" = "d0"."order_id"');
		expect(log[1]!.text).toContain('"orders"."id" = "d1"."order_id"');
	});

	it('the requester is read when the statement is built', async () => {
		const { db, log } = clients();
		await asA(() => withTenantScope(B, () => db.query.orders.findMany()));
		await asA(() => withAllTenants(() => db.query.orders.findMany()));
		await withRequester({ scope: 'superuser', tenantId: null }, () => db.query.orders.findMany());
		expect(log[0]!.values).toEqual([USER, B]);
		expect(guards(log[1]!.text)).toEqual({ softDelete: 1, user: 1, tenant: 0 });
		expect(log[2]!.text).toContain('"d0"."tenant_id" is null');
	});

	it('no requester, or one with no tenant: throws, names the read, sends nothing', async () => {
		const { db, log } = clients();
		const read = async () => await db.query.orders.findMany({ where: { status: 'open' } });
		await expect(read()).rejects.toThrow(/^db\.query\.orders: No requester context active\./);
		await expect(withRequester({ userId: USER }, read)).rejects.toThrow(/^db\.query\.orders: no tenant in the ambient/);
		expect(log).toEqual([]);
	});
});

describe('every client it hands out is scoped too', () => {
	it('a transaction, one inside it, and one inside that; the config reaches Drizzle', async () => {
		const { db, log } = clients();
		await asA(() =>
			db.transaction(
				async (tx) => {
					await tx.query.orders.findMany();
					await tx.transaction(async (inner) => {
						await inner.query.orders.findMany();
						await inner.transaction(async (innermost) => {
							await innermost.query.orders.findMany();
						});
					});
				},
				{ isolationLevel: 'serializable' },
			),
		);
		expect(log[0]!.text).toBe('begin isolation level serializable');
		const reads = log.filter((s) => s.text.startsWith('select'));
		expect(reads.map((s) => guards(s.text))).toEqual([ONCE, ONCE, ONCE]);
	});

	// A set reads from its primary; a replica is another client, picked through `$replica`.
	it('a replica set wrapped whole, every client it hands out, and a transaction', async () => {
		const log: Array<Statement & { on: string }> = [];
		const [primary, r1, r2] = ['primary', 'r1', 'r2'].map((name) => rawDb(name, log).db);
		let next = 0;
		const set = scopedClient(withReplicas(primary!, [r1!, r2!], (rs) => rs[next++ % 2]!), SCOPES);
		await asA(async () => {
			await set.query.orders.findMany();
			await set.$replica.query.orders.findMany();
			await set.$replica.query.orders.findMany();
			await set.$primary.query.orders.findMany();
			for (const each of set.$replicas) await each.query.orders.findMany();
			await set.transaction(async (tx) => {
				await tx.query.orders.findMany();
			});
		});
		const reads = log.filter((s) => s.text.startsWith('select'));
		// The choice of replica is still the set's own.
		expect(reads.map((s) => s.on)).toEqual(['primary', 'r1', 'r2', 'primary', 'r1', 'r2', 'primary']);
		expect(reads.map((s) => guards(s.text))).toEqual(reads.map(() => ONCE));
	});

	it('a client wrapped twice still reads, and its methods can be replaced as Drizzle\'s can', async () => {
		const { db, log } = clients();
		const twice = scopedClient(db, SCOPES);
		await asA(() => twice.query.orders.findMany());
		await asA(() => twice.transaction(async (tx) => void (await tx.query.orders.findMany())));
		const reads = log.filter((s) => s.text.startsWith('select'));
		expect(reads.map((s) => guards(s.text).tenant)).toEqual([2, 2]);

		const traced = new Proxy(db, {
			get: (target, key) => (key === 'transaction' ? () => 'the proxy\'s' : Reflect.get(target, key)),
		});
		expect(traced.transaction(async () => undefined) as unknown).toBe('the proxy\'s');
		const stub = async () => 'a stub' as never;
		db.transaction = stub;
		expect(db.transaction).toBe(stub);
	});

	it('is still Drizzle\'s client for everything else', () => {
		const { raw, db } = clients();
		expect(db).toBeInstanceOf(NodePgDatabase);
		expect(db.$client).toBe(raw.$client);
		expect(Object.keys(db.query)).toEqual(Object.keys(raw.query));
		expect((db.query as Record<string, unknown>).unknown).toBeUndefined();
	});
});

describe('what it refuses', () => {
	it('a table with no scope declared, by name; and reads it once it has one', async () => {
		const { raw, db, log } = clients();
		const text =
			"db.query.auditNotes: this table has no scope declared, so this read would return every tenant's rows. " +
			'Declare one where the client is built, scopedClient(…, { ...SCOPES, auditNotes: tableScope(auditNotes, { … }) }), ' +
			"or say why not: unscopedClient(db, 'the reason').";
		expect(() => db.query.auditNotes.findMany()).toThrow(text);
		expect(() => db.query.auditNotes.findFirst()).toThrow(text);
		expect(log).toEqual([]);
		await scopedClient(raw, { ...SCOPES, auditNotes: tableScope(auditNotes, UNSCOPED) }).query.auditNotes.findMany();
		expect(log).toHaveLength(1);
	});

	it('prepare(), on a scoped table and an unscoped one; placeholders still work', async () => {
		const { db, log } = clients();
		await asA(async () => {
			const read = db.query.orders.findMany({ where: { status: sql.placeholder('status') } });
			expect(() => read.prepare('open')).toThrow(
				'db.query.orders: a prepared read keeps the tenant it was prepared under, so the scoped client refuses prepare(). ' +
					'Await the query instead (placeholders work: .execute({ … })), or say why not: ' +
					"unscopedClient(db, 'the reason').",
			);
			expect(() => db.query.tags.findMany().prepare('t')).toThrow(/^db\.query\.tags: a prepared read keeps/);
			await read.execute({ status: 'open' });
		});
		expect(log[0]!.values).toEqual(['open', USER, A]);
	});
});

describe('unscopedClient', () => {
	it('returns Drizzle\'s own client, and its own transaction\'s handle; hops stay scoped', async () => {
		const { raw, db, log } = clients();
		expect(unscopedClient(db, 'a test')).toBe(raw);
		expect(unscopedClient(raw, 'a test')).toBe(raw);
		await asA(() => unscopedClient(db, 'a test').query.orders.findMany({ with: { parent: true } }));
		expect(guards(log[0]!.text)).toEqual({ softDelete: 0, user: 0, tenant: 0 });
		expect(guards(log[0]!.text, '"d1"')).toEqual(ONCE);
		await db.transaction(async (tx) => {
			const own = unscopedClient(tx, 'a test');
			expect(own).not.toBe(tx);
			expect(own).not.toBe(raw as never);
			await own.query.orders.findMany();
		});
		expect(guards(log.at(-2)!.text)).toEqual({ softDelete: 0, user: 0, tenant: 0 });
	});

	it('refuses a blank reason', () => {
		expect(() => unscopedClient(clients().db, '  ')).toThrow(
			"unscopedClient: the reason is blank. Say why this code reads outside the scope: unscopedClient(db, 'the reason').",
		);
	});
});

describe('a repository on the scoped client: each guard once', () => {
	it('is in the SQL once, as on the raw client, with the repository\'s own filter', async () => {
		const { raw, db, log } = clients();
		await asA(() => new OrderRepository(raw).open());
		await asA(() => new OrderRepository(db).open());
		expect(log.map((s) => guards(s.text))).toEqual([ONCE, ONCE]);
		for (const s of log) expect(s.text).toContain('"d0"."status" = $');
	});

	it('a part\'s owner is checked by one EXISTS, not two', async () => {
		const { raw, db, log } = clients();
		await asA(() => new LineRepository(raw).byLabel('x'));
		await asA(() => new LineRepository(db).byLabel('x'));
		expect(log.map((s) => times(s.text, 'exists (select 1 from "orders"'))).toEqual([1, 1]);
	});

	it('a link\'s end is checked by one EXISTS, not two', async () => {
		const { raw, db, log } = clients();
		await asA(() => new OrderTagRepository(raw).byTag('x'));
		await asA(() => new OrderTagRepository(db).byTag('x'));
		expect(log.map((s) => times(s.text, LINK_END))).toEqual([1, 1]);
		for (const s of log) expect(s.text).toContain('"d0"."tag_id" = $');
	});

	it('a family base\'s child\'s owner is checked by one NOT EXISTS, not two (FAM-2)', async () => {
		const children = [{ table: orderLines, ownerScope: ORDER_LINES_SCOPE.ownerScope! }];
		class BaseRowRepository extends OrderRepository {
			protected override readonly behaviors: BehaviorConfig = { timestamps: false, softDelete: false, userTracking: false, tenantScoped: false, children };
		}
		const { raw, log } = clients();
		const scope = tableScope(orders, { ...UNSCOPED, children });
		await asA(() => new BaseRowRepository(raw).open());
		await asA(() => new BaseRowRepository(scopedClient(raw, { ...SCOPES, orders: scope })).open());
		expect(log.map((s) => times(s.text, 'not exists (select 1 from "order_lines"'))).toEqual([1, 1]);
	});

	it('or(x, the repository\'s scope) keeps every row in scope: the scope is `true`, not dropped', async () => {
		const { db, log } = clients();
		await asA(() => new OrderRepository(db).openOrInScope());
		expect(afterFrom(log[0]!.text)).toMatch(/^ as "d0" where \(+"d0"\."status" = \$1\) or \(true\)+ and \(/);
		expect(guards(log[0]!.text)).toEqual(ONCE);
	});

	it('a missing requester throws from the repository\'s own check, naming the repository', async () => {
		const { db, log } = clients();
		const repo = new OrderRepository(db);
		await expect((async () => await repo.open())()).rejects.toThrow(/^OrderRepository: No requester context active\./);
		await expect(withRequester({ userId: USER }, () => repo.open())).rejects.toThrow(/^OrderRepository: no tenant in/);
		expect(log).toEqual([]);
	});
});

describe('the client\'s scope never depends on the caller\'s filter', () => {
	it('a repository left on default behaviors still gets it', async () => {
		class Plain extends BaseRepository<unknown, typeof orders, Relations> {
			readonly table = orders;
			open() {
				return this.db.query.orders.findMany({ where: { RAW: this.rootFilter((t) => eq(t.status, 'open')) } });
			}
		}
		const { db, log } = clients();
		await asA(() => new Plain(db).open());
		expect(guards(log[0]!.text)).toEqual(ONCE);
	});

	it('so does one whose scopeAndOn drops the scope', async () => {
		class Widened extends OrderRepository {
			protected override scopeAndOn(_t: PgTable, extra: SQL | undefined) {
				return extra;
			}
		}
		const { db, log } = clients();
		await asA(() => new Widened(db).open());
		expect(guards(log[0]!.text)).toEqual(ONCE);
	});

	it('a repository\'s condition that differs stays: another tenant column', async () => {
		class ByRegion extends OrderRepository {
			protected override readonly behaviors: BehaviorConfig = {
				timestamps: false,
				softDelete: true,
				userTracking: true,
				tenantScoped: true,
				tenantColumn: 'regionId',
			};
		}
		const { db, log } = clients();
		await asA(() => new ByRegion(db).open());
		expect(log[0]!.text).toContain('"d0"."region_id" = $');
		expect(guards(log[0]!.text)).toEqual(ONCE);
	});

	it('a part whose owner scope is another object keeps its own EXISTS', async () => {
		class Copied extends LineRepository {
			protected override readonly behaviors: BehaviorConfig = {
				timestamps: false,
				softDelete: false,
				userTracking: false,
				tenantScoped: true,
				tenantColumn: 'tenantId',
				ownerScope: { ...ORDER_LINES_SCOPE.ownerScope! },
			};
		}
		const { db, log } = clients();
		await asA(() => new Copied(db).byLabel('x'));
		expect(times(log[0]!.text, 'exists (select 1 from "orders"')).toBe(2);
	});

	// One row per axis: the repository has the guard, the client's scope for the same table doesn't, so it must stay.
	const TENANT = { tenantScoped: true, tenantColumn: 'tenantId' } as const;
	const NONE = { tenantScoped: false } as const;
	const other = { table: orders, scope: { ...NONE, softDelete: true, userTracking: false } } as const;
	const lines = () => [{ table: orderLines, ownerScope: { ...other, key: 'orderId' } }];
	const own: Array<[axis: string, behaviors: Partial<BehaviorConfig>, rendered: string]> = [
		['softDelete', { softDelete: true }, '"d0"."deleted_at" is null'],
		['userTracking', { userTracking: true }, '"d0"."user_id" = '],
		['tenant', TENANT, '"d0"."tenant_id" = '],
		['baseScope', { baseScope: other }, 'where (("orders"."id" = "d0"."id")'],
		['ownerScope', { ownerScope: { ...other, key: 'parentId' } }, 'where (("orders"."id" = "d0"."parent_id")'],
		['ends', { ends: [{ ...other, key: 'regionId' }] }, 'where (("orders"."id" = "d0"."region_id")'],
		['children', { children: lines() }, 'not exists (select 1 from "order_lines" where "order_lines"."id" = "d0"."id" and not exists'],
	];
	for (const [axis, behaviors, rendered] of own) {
		it(`a guard only the repository has stays: ${axis}`, async () => {
			class Narrow extends OrderRepository {
				protected override readonly behaviors = {
					timestamps: false,
					softDelete: false,
					userTracking: false,
					...NONE,
					...behaviors,
				} as BehaviorConfig;
			}
			// The client's scope has every axis but this one; then, for a scope that is an object, a different object on it.
			const differs: ScopeConfig = {
				...(axis === 'tenant' ? NONE : TENANT),
				softDelete: axis !== 'softDelete',
				userTracking: axis !== 'userTracking',
				baseScope: { ...other },
				ownerScope: { ...other, key: 'parentId' },
				ends: [{ ...other, key: 'regionId' }],
				children: lines(),
			};
			const without: ScopeConfig = { ...differs, ...(axis in differs && axis.match(/Scope|ends|children/) ? { [axis]: undefined } : {}) };
			for (const scope of [without, differs]) {
				const { raw, log } = clients();
				const db = scopedClient(raw, { ...SCOPES, orders: tableScope(orders, scope) });
				await asA(() => new Narrow(raw).open());
				await asA(() => new Narrow(db).open());
				// Beside the repository's own filter, on the scoped client as on the raw one.
				const filterOf = (text: string) => text.slice(text.indexOf(' as "d0" where '), text.indexOf('"d0"."status" = $'));
				expect(filterOf(log[0]!.text)).toContain(rendered);
				expect(filterOf(log[1]!.text)).toContain(rendered);
			}
		});
	}

	it('a base scope that is another object stays, as an owner scope does', async () => {
		const scope: ScopeConfig = { ...TENANT, softDelete: false, userTracking: false, baseScope: { ...other } };
		class Child extends OrderRepository {
			protected override readonly behaviors: BehaviorConfig = {
				timestamps: false,
				softDelete: false,
				userTracking: false,
				...TENANT,
				baseScope: { ...other },
			};
		}
		const { raw, log } = clients();
		await asA(() => new Child(scopedClient(raw, { ...SCOPES, orders: tableScope(orders, scope) })).open());
		expect(times(log[0]!.text, 'exists (select 1 from "orders"')).toBe(2);
	});

	it('a filter that runs as another requester keeps its own tenant', async () => {
		const { db, log } = clients();
		const repo = new OrderRepository(db);
		// Bound to B where it was made, and run inside A's `withAllTenants`: the client adds no tenant there.
		const boundToB = await withRequester({ userId: USER, tenantId: B }, () =>
			({ filter: AsyncResource.bind((t: PgTable) => repo.scopeOn(t)!) }),
		);
		await asA(() => withAllTenants(() => db.query.orders.findMany({ where: { RAW: (t) => boundToB.filter(t) } })));
		expect(guards(log[0]!.text)).toEqual({ softDelete: 2, user: 2, tenant: 1 });
		expect(log[0]!.values).toEqual([USER, B, USER]);

		// Another tenant opened inside the filter itself, for the time the filter runs.
		await asA(() =>
			db.query.orders.findMany({
				where: {
					RAW: (t) => {
						let theirs: SQL | undefined;
						void withTenantScope(B, () => {
							theirs = repo.scopeOn(t);
						});
						return theirs!;
					},
				},
			}),
		);
		expect(log[1]!.values).toEqual([USER, B, USER, A]);
	});

	it('a RAW below the top level repeats the scope rather than losing it', async () => {
		const { db, log } = clients();
		const repo = new OrderRepository(db);
		await asA(() =>
			db.query.orders.findMany({ where: { OR: [{ status: 'open' }, { RAW: (t) => repo.scopeOn(t)! }] } }),
		);
		expect(guards(log[0]!.text)).toEqual({ softDelete: 2, user: 2, tenant: 2 });
	});
});

describe('the note lasts for one filter', () => {
	/**
	 * The repository's guards on the table handle Drizzle gave a filter, rendered after that filter's statement was
	 * built (or failed to be). One requester throughout: under another, the note would be ignored, cleared or not.
	 */
	const afterwards = (db: ReturnType<typeof clients>['db'], repo: OrderRepository, filter: (t: PgTable) => SQL) =>
		asA(() => {
			let kept: PgTable | undefined;
			try {
				db.query.orders
					.findMany({
						where: {
							RAW: (t) => {
								kept = t;
								return filter(t);
							},
						},
					})
					.toSQL();
			} catch {
				// the throwing case below
			}
			return guards(render(repo.scopeOn(kept!)!));
		});

	it('is cleared once the filter has returned', async () => {
		const { db } = clients();
		const repo = new OrderRepository(db);
		expect(await afterwards(db, repo, (t) => repo.scopeOn(t)!)).toEqual(ONCE);
	});

	it('is cleared when the filter throws, and the next read of the table is whole', async () => {
		const { db, log } = clients();
		const repo = new OrderRepository(db);
		const after = await afterwards(db, repo, () => {
			throw new Error('a broken filter');
		});
		expect(after).toEqual(ONCE);
		await asA(() => repo.open());
		expect(guards(log[0]!.text)).toEqual(ONCE);
	});

	it('a hop into the same table keeps its scope, by with and by a relation in where', async () => {
		const { db, log } = clients();
		const repo = new OrderRepository(db);
		await asA(() =>
			db.query.orders.findMany({
				where: { RAW: (t) => repo.scopeOn(t)!, parent: { status: 'open' } },
				with: { parent: true },
			}),
		);
		const text = log[0]!.text;
		expect(guards(text, '"d0"')).toEqual(ONCE);
		expect(guards(text, '"d1"')).toEqual(ONCE);
		expect(guards(text, '"f0"')).toEqual(ONCE);
	});

	it('a filter that builds other queries leaves them whole, and itself scoped once', async () => {
		const { db, log } = clients();
		const repo = new OrderRepository(db);
		const inner: string[] = [];
		await asA(() =>
			db.query.orders.findMany({
				where: {
					RAW: (t) => {
						inner.push(db.query.orders.findMany().toSQL().sql, repo.open().toSQL().sql);
						inner.push(db.select().from(orders).where(inScope.orders(orders, 'x')).toSQL().sql.replaceAll('"orders".', '"d0".'));
						return repo.scopeOn(t)!;
					},
				},
			}),
		);
		expect(inner.map((text) => guards(text))).toEqual([ONCE, ONCE, ONCE]);
		expect(guards(log[0]!.text)).toEqual(ONCE);
	});
});

describe('inScope: one table\'s scope as SQL, for a statement the client does not cover', () => {
	it('a root in where and a joined table in on, each on the handle it is given', async () => {
		const { db } = clients();
		const parent = alias(orders, 'parent');
		const text = await asA(
			() =>
				db
					.select({ id: orders.id })
					.from(orders)
					.leftJoin(parent, inScope.orders(parent, 'Report'))
					.where(inScope.orders(orders, 'Report'))
					.toSQL().sql,
		);
		expect(guards(text, '"orders"')).toEqual(ONCE);
		expect(guards(text, '"parent"')).toEqual(ONCE);
	});

	it('refuses another table, and an alias of one, whose columns fit the type', () => {
		const text =
			"Report: inScope was given 'customers' for the scope of 'tags', which says nothing about its rows. " +
			"Use the inScope entry of 'customers', or pass 'tags' or an alias of it.";
		expect(() => inScope.tags(customers, 'Report')).toThrow(text);
		expect(() => inScope.tags(alias(customers, 'tags'), 'Report')).toThrow(text);
		expect(() => inScope.tags(billingTags, 'Report')).toThrow("Report: inScope was given 'billing.tags' for the scope of 'tags'");
		// The table, an alias of it, and the handle a relational filter is given are all `tags`.
		expect(render(inScope.tags(tags, 'Report'))).toBe('true');
		expect(render(inScope.tags(alias(tags, 't'), 'Report'))).toBe('true');
		const { db } = clients();
		expect(() => db.query.tags.findMany({ where: { RAW: (t) => inScope.tags(t, 'Report') } }).toSQL()).not.toThrow();
	});

	it('covers a link', async () => {
		const { db } = clients();
		const text = await asA(() => db.select().from(orderTags).where(inScope.orderTags(orderTags, 'Report')).toSQL().sql);
		expect(times(text, LINK_END)).toBe(1);
	});

	it('names its owner when there is no requester', () => {
		expect(() => inScope.orders(orders, 'Report')).toThrow(/^Report: No requester context active\./);
	});

	it('a scope that asks nothing of this requester is `true`, never undefined', async () => {
		const byUser: ScopeConfig = { tenantScoped: false, softDelete: false, userTracking: true };
		const superuser = { userId: 'user-a', scope: 'superuser' } as const;
		expect(await withRequester(superuser, () => render(scopeSql(tableScope(orders, byUser))(orders, 'Report')))).toBe('true');
	});
});
