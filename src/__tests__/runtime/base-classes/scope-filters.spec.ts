/**
 * `scope-filters.ts` — the scope predicate for ONE table (REL-2 §3, #587).
 *
 * The rule under test is charter I3: the root and every hop of an include tree
 * carry the SAME guards, built by the same function. These tests pin the function
 * itself; `hop-scope-sql.spec.ts` pins the SQL it renders inside a real relations
 * manifest, and `test/scaffold/tests/relation-scope.test.ts` pins the rows.
 */
import { describe, expect, it } from 'bun:test';
import { alias, PgDialect, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import {
	assertUserInScope,
	hopScope,
	isUnscoped,
	ownerOfNew,
	scopeFilter,
	tenantPredicateFor,
	userScopePredicateFor,
	withoutLifecycle,
	type ScopeConfig,
} from '../../../../runtime/base-classes/scope-filters';
import {
	CrossUserWriteError,
	MissingTenantIdError,
	MissingUserIdError,
	SYSTEM_ACTOR_ID,
	withAllTenants,
	withOrgScope,
	withRequester,
	withSuperuserScope,
	withTenantScope,
	type RequesterContext,
} from '../../../../runtime/base-classes/tenant-context';

const widgets = pgTable('widgets', {
	id: uuid('id').primaryKey().defaultRandom(),
	tenantId: uuid('tenant_id'),
	userId: uuid('user_id'),
	deletedAt: timestamp('deleted_at'),
	name: text('name').notNull(),
});

/** A table with none of the scope columns — the throw-on-missing-column case. */
const bare = pgTable('bare', {
	id: uuid('id').primaryKey().defaultRandom(),
	name: text('name').notNull(),
});

// `tenantColumn` is required whenever `tenantScoped` (the union); the helper names
// the default key so a test only spells it when it is the subject.
const cfg = (
	over: { tenantScoped?: boolean; tenantColumn?: string; softDelete?: boolean; userTracking?: boolean } = {},
): ScopeConfig => {
	const rest = {
		softDelete: over.softDelete ?? false,
		userTracking: over.userTracking ?? false,
	};
	return over.tenantScoped
		? { tenantScoped: true, tenantColumn: over.tenantColumn ?? 'tenantId', ...rest }
		: { tenantScoped: false, ...rest };
};

const dialect = new PgDialect();

/** Render a predicate to real SQL + bind params, driver-free. */
function render(predicate: ReturnType<typeof scopeFilter>): {
	sql: string;
	params: unknown[];
} {
	if (!predicate) throw new Error('expected a predicate');
	const query = dialect.sqlToQuery(predicate);
	return { sql: query.sql, params: query.params };
}

describe('isUnscoped', () => {
	it('is true only when no axis is declared', () => {
		expect(isUnscoped(cfg())).toBe(true);
		expect(isUnscoped(cfg({ softDelete: true }))).toBe(false);
		expect(isUnscoped(cfg({ userTracking: true }))).toBe(false);
		expect(isUnscoped(cfg({ tenantScoped: true }))).toBe(false);
	});
});

describe('tenantPredicateFor', () => {
	it('an EXPLICIT null is the null-tenant partition — IS NULL, not a wildcard', () => {
		const p = tenantPredicateFor(widgets, null, 'T', 'tenantId');
		expect(p).toBeDefined();
		expect(render(p).sql).toContain('is null');
	});

	it('a string is an equality on tenant_id', () => {
		const p = tenantPredicateFor(widgets, 'T1', 'T', 'tenantId');
		expect(p).toBeDefined();
		expect(render(p).sql).toContain('tenant_id');
	});

	it('throws, naming the owner, when the table has no tenant_id', () => {
		expect(() => tenantPredicateFor(bare, 'T1', 'accounts.contacts', 'tenantId')).toThrow(
			"accounts.contacts: table has no column 'tenantId'",
		);
	});
});

describe('userScopePredicateFor', () => {
	it('throws with no ambient context, naming the owner', () => {
		expect(() => userScopePredicateFor(widgets, 'WidgetRepository')).toThrow(
			/^WidgetRepository: No requester context active/,
		);
	});

	it("'superuser' drops the filter entirely", async () => {
		await withSuperuserScope('u1', async () => {
			expect(userScopePredicateFor(widgets, 'T')).toBeUndefined();
		});
	});

	it("'org' with an EMPTY member list matches nothing — fail-closed", async () => {
		await withRequester(
			{ userId: 'u1', organizationId: 'o1', scope: 'org', orgUserIds: [] },
			async () => {
				const p = userScopePredicateFor(widgets, 'T');
				expect(p).toBeDefined();
				expect(render(p).sql).toContain('false');
			},
		);
	});

	it("'org' with members filters by user_id IN (…)", async () => {
		await withOrgScope('u1', 'o1', ['u1', 'u2'], async () => {
			const p = userScopePredicateFor(widgets, 'T');
			expect(render(p).sql).toContain('user_id');
		});
	});
});

describe('scopeFilter', () => {
	it('is undefined when nothing is declared', () => {
		expect(scopeFilter(widgets, cfg(), 'T')).toBeUndefined();
	});

	it('is undefined for a config that filters nothing at runtime (a superuser on the user axis)', async () => {
		await withSuperuserScope('u1', async () => {
			expect(scopeFilter(widgets, cfg({ userTracking: true }), 'T')).toBeUndefined();
		});
	});

	it('combines soft-delete, the user axis and the tenant axis in that order', async () => {
		await withRequester(
			{ userId: 'u1', organizationId: null, tenantId: 'T1' },
			async () => {
				const p = scopeFilter(
					widgets,
					cfg({ softDelete: true, userTracking: true, tenantScoped: true }),
					'T',
				);
				const text = render(p).sql;
				expect(text.indexOf('deleted_at')).toBeGreaterThanOrEqual(0);
				expect(text.indexOf('deleted_at')).toBeLessThan(text.indexOf('user_id'));
				expect(text.indexOf('user_id')).toBeLessThan(text.indexOf('tenant_id'));
			},
		);
	});

	it('a tenant-scoped config with a context but no tenant throws', async () => {
		await withRequester({ userId: 'u1', organizationId: null }, async () => {
			expect(() =>
				scopeFilter(widgets, cfg({ tenantScoped: true }), 'accounts'),
			).toThrow(MissingTenantIdError);
		});
	});

	it('a tenant-scoped config with NO context at all throws', () => {
		expect(() =>
			scopeFilter(widgets, cfg({ tenantScoped: true }), 'accounts'),
		).toThrow(/No requester context active/);
	});

	it('withTenantScope changes the tenant a hop reads, per call', async () => {
		await withRequester(
			{ userId: 'u1', organizationId: null, tenantId: 'T1' },
			async () => {
				const outer = scopeFilter(widgets, cfg({ tenantScoped: true }), 'T');
				await withTenantScope('T2', async () => {
					const inner = scopeFilter(widgets, cfg({ tenantScoped: true }), 'T');
					// Same shape, different bound value — the point of reading the ALS at
					// query-build time rather than at module load (REL-2 §1.2).
					expect(render(inner).sql).toBe(render(outer).sql);
					expect(inner).not.toBe(outer);
				});
			},
		);
	});

	it('withAllTenants drops the tenant predicate but keeps the others', async () => {
		await withRequester(
			{ userId: 'u1', organizationId: null, tenantId: 'T1' },
			async () => {
				await withAllTenants(async () => {
					const p = scopeFilter(
						widgets,
						cfg({ tenantScoped: true, softDelete: true }),
						'T',
					);
					const text = render(p).sql;
					expect(text).toContain('deleted_at');
					expect(text).not.toContain('tenant_id');
				});
			},
		);
	});
});

describe('hopScope', () => {
	it('renders `true` rather than nothing when a config resolves to no predicate (a superuser)', async () => {
		// A relation `where` takes a SQL, not SQL | undefined. Returning nothing
		// would drop the relation's own join condition.
		await withSuperuserScope('u1', async () => {
			expect(render(hopScope(widgets, cfg({ userTracking: true }), 'a.b')).sql).toBe('true');
		});
	});

	it('is the SAME predicate the root uses — not a second implementation', async () => {
		await withRequester(
			{ userId: 'u1', organizationId: null, tenantId: 'T1' },
			async () => {
				const config = cfg({ softDelete: true, tenantScoped: true });
				expect(render(hopScope(widgets, config, 'a.b')).sql).toBe(
					render(scopeFilter(widgets, config, 'a.b')).sql,
				);
			},
		);
	});

	it('names the relation when a scoped target has no tenant column', async () => {
		// Only reachable once a tenant is actually resolvable: with no context the
		// missing boundary is what throws, before the column is touched.
		await withRequester(
			{ userId: 'u1', organizationId: null, tenantId: 'T1' },
			async () => {
				expect(() =>
					hopScope(bare, cfg({ tenantScoped: true }), 'accounts.parentAccount'),
				).toThrow("accounts.parentAccount: table has no column 'tenantId'");
			},
		);
	});
});

describe('a requester with no userId — a tenant-only boundary (#853)', () => {
	const tenantOnly = { tenantId: 't-1' };

	it('needs no userId when nothing reads the user axis', async () => {
		await withRequester(tenantOnly, async () => {
			const { sql } = render(scopeFilter(widgets, cfg({ tenantScoped: true }), 'W'));
			expect(sql).toContain('"tenant_id" = $1');
			expect(sql).not.toContain('user_id');
		});
	});

	it("'user' scope on a user_tracking table throws MissingUserIdError, naming the owner", async () => {
		// Applying no filter here would hand a tenant-only caller every user's rows.
		await withRequester(tenantOnly, async () => {
			expect(() => userScopePredicateFor(widgets, 'WidgetRepository')).toThrow(MissingUserIdError);
			expect(() => userScopePredicateFor(widgets, 'WidgetRepository')).toThrow(/WidgetRepository/);
			expect(() =>
				scopeFilter(widgets, cfg({ userTracking: true, tenantScoped: true }), 'W'),
			).toThrow(MissingUserIdError);
		});
		// A blank id beside a role is a key and no person: not the owner of the rows whose user is blank.
		await withRequester({ userId: ' ', roles: ['robot'] }, async () => {
			expect(() => userScopePredicateFor(widgets, 'WidgetRepository')).toThrow(MissingUserIdError);
		});
	});

	it('an include hop onto a user_tracking target throws the same error, naming the relation', async () => {
		await withRequester(tenantOnly, async () => {
			expect(() => hopScope(widgets, cfg({ userTracking: true }), 'accounts.widgets')).toThrow(MissingUserIdError);
			expect(() => hopScope(widgets, cfg({ userTracking: true }), 'accounts.widgets')).toThrow(/accounts\.widgets/);
		});
	});

	it('with NO context at all a hop onto a user_tracking target throws, naming the relation (USER-1)', () => {
		expect(() => hopScope(widgets, cfg({ userTracking: true }), 'accounts.widgets')).toThrow(
			/^accounts\.widgets: No requester context active/,
		);
	});

	it("'superuser' scope still needs no userId", async () => {
		await withRequester({ ...tenantOnly, scope: 'superuser' }, async () => {
			expect(userScopePredicateFor(widgets, 'W')).toBeUndefined();
		});
	});

	it("'org' scope still needs no userId — it filters by the member list", async () => {
		await withRequester({ ...tenantOnly, scope: 'org', orgUserIds: ['u1', 'u2'] }, async () => {
			const { sql, params } = render(userScopePredicateFor(widgets, 'W'));
			expect(sql).toMatch(/"user_id" in/i);
			expect(params).toEqual(['u1', 'u2']);
		});
	});
});

// USER-1 — whose row a write makes: a user the requester reads as, or refused. Each scope once, for the owner a write
// names and for the one it leaves out.
describe('ownerOfNew — whose row a create makes (USER-1)', () => {
	const said = (named?: string | null): string | null => {
		try {
			return ownerOfNew(named, 'W');
		} catch (err) {
			return (err as Error).name;
		}
	};
	const cases: Array<[string, RequesterContext, Record<string, string | null>]> = [
		["'user' writes its own", { userId: 'a' }, { left: 'a', a: 'a', b: 'CrossUserWriteError', none: 'CrossUserWriteError' }],
		[
			"'org' writes its members'",
			{ userId: 'admin', scope: 'org', orgUserIds: ['admin', 'a'] },
			{ left: 'admin', a: 'a', b: 'CrossUserWriteError', none: 'CrossUserWriteError' },
		],
		[
			"an 'org' with no members writes nothing",
			{ userId: 'admin', scope: 'org' },
			{ left: 'CrossUserWriteError', a: 'CrossUserWriteError', b: 'CrossUserWriteError', none: 'CrossUserWriteError' },
		],
		["a superuser writes anyone's, and a row nobody owns", { userId: 'admin', scope: 'superuser' }, { left: 'admin', a: 'a', b: 'b', none: null }],
		[
			'a job acts for nobody, so it names the owner',
			{ userId: SYSTEM_ACTOR_ID, scope: 'superuser' },
			{ left: 'MissingUserIdError', a: 'a', b: 'b', none: null },
		],
	];
	for (const [name, ctx, want] of cases) {
		it(name, async () => {
			await withRequester(ctx, async () => {
				expect({ left: said(), a: said('a'), b: said('b'), none: said(null) }).toEqual(want as never);
			});
		});
	}

	it("the ids that name the app are nobody: the acting user owns the row, or it is refused", async () => {
		await withRequester({ userId: 'a' }, async () => expect(said('system')).toBe('a'));
		await withRequester({ userId: SYSTEM_ACTOR_ID, scope: 'superuser' }, async () => {
			expect(said('system')).toBe('MissingUserIdError');
			expect(said(SYSTEM_ACTOR_ID)).toBe('MissingUserIdError');
			expect(() => ownerOfNew(undefined, 'NoteRepository')).toThrow(/^NoteRepository: .*Name the owner with userId/);
		});
	});

	it('an update cannot name them either, not even as a superuser', async () => {
		await withRequester({ userId: SYSTEM_ACTOR_ID, scope: 'superuser' }, async () => {
			for (const id of ['system', SYSTEM_ACTOR_ID]) expect(() => assertUserInScope(id, 'W')).toThrow(CrossUserWriteError);
			expect(() => assertUserInScope('a', 'W')).not.toThrow();
			expect(() => assertUserInScope(null, 'W')).not.toThrow();
		});
	});

	it('throws with no requester', () => {
		expect(() => ownerOfNew('a', 'NoteRepository')).toThrow(/^NoteRepository: No requester context active/);
	});
});

// RFC-0006 §2.3 — a child of a `user_tracking` base: the base's USER axis rides inside the one `EXISTS`, rendered
// against the BASE table (the child declares no `user_id` of its own, R5).
describe('baseScope — a user_tracking base (RFC-0006 §2.3)', () => {
	const baseRows = pgTable('base_rows', {
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id'),
	});
	const childRows = pgTable('child_rows', {
		id: uuid('id').primaryKey(),
		body: text('body').notNull(),
	});
	const child: ScopeConfig = {
		tenantScoped: false,
		softDelete: false,
		userTracking: false,
		baseScope: { table: baseRows, scope: { tenantScoped: false, softDelete: false, userTracking: true } },
	};
	const U1 = '11111111-1111-4111-8111-111111111111';

	it("the EXISTS carries the base's user guard, on the base table, bound to the ambient user", async () => {
		let out!: ReturnType<typeof render>;
		await withRequester({ userId: U1, organizationId: null }, async () => {
			out = render(scopeFilter(childRows, child, 'child_rows'));
		});
		expect(out.sql).toMatch(/^exists \(select 1 from "base_rows" where \(*"base_rows"\."id" = "child_rows"\."id"\)* and \(*"base_rows"\."user_id" = \$1\)*\)$/);
		expect(out.params).toEqual([U1]);
	});

	it('with no requester it throws', () => {
		expect(() => scopeFilter(childRows, child, 'child_rows')).toThrow(/No requester context active/);
	});

	it('a superuser carries no user guard', async () => {
		await withSuperuserScope(U1, async () => {
			expect(scopeFilter(childRows, child, 'child_rows')).toBeUndefined();
		});
	});
});

// PART-2 — a part is in scope exactly when its owner is: one EXISTS on the owner row under the owner's own scope (its
// tenant axis off: the part's tenant is pinned to the owner's by the composite key), nested for a chain.
describe('ownerScope — a part follows its owner (PART-2)', () => {
	const orders = pgTable('orders', {
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id'),
		deletedAt: timestamp('deleted_at'),
	});
	const lines = pgTable('lines', {
		id: uuid('id').primaryKey().defaultRandom(),
		orderId: uuid('order_id').notNull(),
	});
	const notes = pgTable('notes', {
		id: uuid('id').primaryKey().defaultRandom(),
		lineId: uuid('line_id').notNull(),
	});
	const orderScope = (over: Partial<ScopeConfig> = {}): ScopeConfig =>
		({ tenantScoped: false, softDelete: true, userTracking: false, ...over }) as ScopeConfig;
	const lineScope = (owner: ScopeConfig): ScopeConfig => ({
		tenantScoped: false,
		softDelete: false,
		userTracking: false,
		ownerScope: { table: orders, key: 'orderId', scope: owner },
	});
	const existsOnOrders = (part: string) =>
		`exists \\(select 1 from "orders" where \\(*"orders"\\."id" = "${part}"\\."order_id"\\)* and \\(*"orders"\\."deleted_at" is null\\)*\\)`;

	it("the EXISTS joins the owner's id to the part's key and carries the owner's soft delete", () => {
		const out = render(scopeFilter(lines, lineScope(orderScope()), 'lines'));
		expect(out.sql).toMatch(new RegExp(`^${existsOnOrders('lines')}$`));
		expect(out.params).toEqual([]);
	});

	it('renders against an aliased root (RQBv2 aliases it), the owner by its real name', () => {
		const d0 = alias(lines, 'd0');
		const out = render(scopeFilter(d0, lineScope(orderScope()), 'lines'));
		expect(out.sql).toMatch(new RegExp(`^${existsOnOrders('d0')}$`));
	});

	it("a chain nests: a note's line must be in scope, and so the line's order", () => {
		const noteScope: ScopeConfig = {
			tenantScoped: false,
			softDelete: false,
			userTracking: false,
			ownerScope: { table: lines, key: 'lineId', scope: lineScope(orderScope()) },
		};
		const out = render(scopeFilter(notes, noteScope, 'notes'));
		expect(out.sql).toMatch(
			new RegExp(
				`^exists \\(select 1 from "lines" where \\(*"lines"\\."id" = "notes"\\."line_id"\\)* and \\(*${existsOnOrders('lines')}\\)*\\)$`,
			),
		);
	});

	it("the owner's user axis rides inside the EXISTS, on the owner table", async () => {
		const U1 = '11111111-1111-4111-8111-111111111111';
		let out!: ReturnType<typeof render>;
		await withRequester({ userId: U1, organizationId: null }, async () => {
			out = render(scopeFilter(lines, lineScope(orderScope({ softDelete: false, userTracking: true })), 'lines'));
		});
		expect(out.sql).toMatch(/^exists \(select 1 from "orders" where \(*"orders"\."id" = "lines"\."order_id"\)* and \(*"orders"\."user_id" = \$1\)*\)$/);
		expect(out.params).toEqual([U1]);
	});

	it("an owner whose guards resolve to nothing adds no EXISTS (a superuser); with no requester it throws", async () => {
		const scope = lineScope(orderScope({ softDelete: false, userTracking: true }));
		await withSuperuserScope('u1', async () => {
			expect(scopeFilter(lines, scope, 'lines')).toBeUndefined();
		});
		expect(() => scopeFilter(lines, scope, 'lines')).toThrow(/^lines: No requester context active/);
	});

	it('withoutLifecycle (a by-id write) drops the soft delete at every level and keeps the user axis', async () => {
		const chain: ScopeConfig = {
			tenantScoped: false,
			softDelete: true,
			userTracking: false,
			ownerScope: { table: lines, key: 'lineId', scope: lineScope(orderScope({ userTracking: true })) },
		};
		const off = withoutLifecycle(chain);
		expect(off.softDelete).toBe(false);
		expect(off.ownerScope?.scope.ownerScope?.scope.softDelete).toBe(false);
		expect(off.ownerScope?.scope.ownerScope?.scope.userTracking).toBe(true);
		// Only soft delete in the chain: nothing left to apply.
		expect(scopeFilter(notes, withoutLifecycle({ ...chain, ownerScope: { table: lines, key: 'lineId', scope: lineScope(orderScope()) } }), 'notes')).toBeUndefined();
	});

	it('a part with an owner scope is not unscoped', () => {
		expect(isUnscoped(lineScope(orderScope()))).toBe(false);
	});

	it("a family base that is a part: the child's base EXISTS carries the base's owner EXISTS", () => {
		const labors = pgTable('labors', { id: uuid('id').primaryKey() });
		const child: ScopeConfig = {
			tenantScoped: false,
			softDelete: false,
			userTracking: false,
			baseScope: { table: lines, scope: lineScope(orderScope()) },
		};
		const out = render(scopeFilter(labors, child, 'labors'));
		expect(out.sql).toMatch(
			new RegExp(
				`^exists \\(select 1 from "lines" where \\(*"lines"\\."id" = "labors"\\."id"\\)* and \\(*${existsOnOrders('lines')}\\)*\\)$`,
			),
		);
		// A by-id write: the owner's soft delete is the only guard below, so nothing is left.
		expect(scopeFilter(labors, withoutLifecycle(child), 'labors')).toBeUndefined();
	});
});

// FAM-2 — a family's base row is in scope only while its child's owner is: NOT EXISTS a child row whose owner is out of
// scope. Never "its child is in scope": an orphan base row has no child row, and `findOrphans()` must still find it.
describe("children — a base row follows its child's owner (FAM-2)", () => {
	const items = pgTable('items', { id: uuid('id').primaryKey(), deletedAt: timestamp('deleted_at') });
	const clips = pgTable('clips', { id: uuid('id').primaryKey(), reelId: uuid('reel_id').notNull() });
	const photos = pgTable('photos', { id: uuid('id').primaryKey(), rollId: uuid('roll_id').notNull() });
	const reels = pgTable('reels', { id: uuid('id').primaryKey(), userId: uuid('user_id'), deletedAt: timestamp('deleted_at') });
	const rolls = pgTable('rolls', { id: uuid('id').primaryKey(), deletedAt: timestamp('deleted_at') });
	const owner = (softDelete: boolean, userTracking: boolean): ScopeConfig => ({ tenantScoped: false, softDelete, userTracking });
	const base = (reel: ScopeConfig, own = false): ScopeConfig => ({
		tenantScoped: false,
		softDelete: own,
		userTracking: false,
		children: [{ table: clips, ownerScope: { table: reels, key: 'reelId', scope: reel } }],
	});
	const U1 = '11111111-1111-4111-8111-111111111111';
	/** Drizzle's grouping parentheses out, so the shape reads. */
	const flat = (scope: SQL | undefined) => render(scope).sql.replace(/[()]/g, '');
	const hidden = (root: string, guard: string) =>
		`not exists select 1 from "clips" where "clips"."id" = "${root}"."id" and not exists select 1 from "reels" where "reels"."id" = "clips"."reel_id" and ${guard}`;

	it('refuses a row whose child has an owner out of scope, on the root as on an aliased one', () => {
		const deleted = '"reels"."deleted_at" is null';
		expect(flat(scopeFilter(items, base(owner(true, false)), 'items'))).toBe(hidden('items', deleted));
		expect(flat(scopeFilter(alias(items, 'd0'), base(owner(true, false)), 'items'))).toBe(hidden('d0', deleted));
	});

	it('comes after the row’s own guards, one conjunct per child', () => {
		const scope: ScopeConfig = {
			...base(owner(true, false), true),
			children: [
				...base(owner(true, false)).children!,
				{ table: photos, ownerScope: { table: rolls, key: 'rollId', scope: owner(true, false) } },
			],
		};
		const out = flat(scopeFilter(items, scope, 'items'));
		expect(out.startsWith(`"items"."deleted_at" is null and ${hidden('items', '"reels"."deleted_at" is null')} and not exists`)).toBe(true);
		expect(out).toContain('"rolls"."id" = "photos"."roll_id"');
	});

	it("the owner's user is asked for: a requester, or refused; a superuser has nothing to filter", async () => {
		const scope = base(owner(false, true));
		await withRequester({ userId: U1 }, async () => {
			expect(flat(scopeFilter(items, scope, 'items'))).toBe(hidden('items', '"reels"."user_id" = $1'));
		});
		await withSuperuserScope('u1', async () => expect(scopeFilter(items, scope, 'items')).toBeUndefined());
		expect(() => scopeFilter(items, scope, 'items')).toThrow(/^items: No requester context active/);
	});

	it('withoutLifecycle (a by-id write) drops the owner’s soft delete and keeps its user', async () => {
		expect(scopeFilter(items, withoutLifecycle(base(owner(true, false))), 'items')).toBeUndefined();
		await withRequester({ userId: U1 }, async () => {
			expect(flat(scopeFilter(items, withoutLifecycle(base(owner(true, true))), 'items'))).toBe(hidden('items', '"reels"."user_id" = $1'));
		});
	});

	it('a base with such a child is not unscoped', () => {
		expect(isUnscoped(base(owner(true, false)))).toBe(false);
	});
});

// LINK-1 — a link (a `pattern: Junction` row) is in scope exactly when both its ends are: one EXISTS per end that can
// drop a row, on the end's row, under the end's WHOLE scope. Its tenant axis stays on, because nothing pins a link's
// tenant the way a composite key pins a part's.
describe('ends — a link is in scope exactly when both its ends are (LINK-1)', () => {
	const shops = pgTable('shops', {
		id: uuid('id').primaryKey().defaultRandom(),
		tenantId: uuid('tenant_id'),
		deletedAt: timestamp('deleted_at'),
	});
	const tools = pgTable('tools', { id: uuid('id').primaryKey().defaultRandom(), deletedAt: timestamp('deleted_at') });
	const shopTools = pgTable('shop_tools', { shopId: uuid('shop_id').notNull(), toolId: uuid('tool_id').notNull() });
	const link: ScopeConfig = {
		...cfg(),
		ends: [
			{ table: shops, key: 'shopId', scope: cfg({ tenantScoped: true, softDelete: true }) },
			{ table: tools, key: 'toolId', scope: cfg({ softDelete: true }) },
		],
	};
	const T1 = '11111111-1111-4111-8111-111111111111';
	const asT1 = <T>(fn: () => Promise<T>) => withRequester({ userId: 'u1', organizationId: null, tenantId: T1 }, fn);

	it("two EXISTS, in the ends' order, each joined on the link's key and carrying its end's whole scope", async () => {
		await asT1(async () => {
			const out = render(scopeFilter(shopTools, link, 'shop_tools'));
			expect(out.sql).toBe(
				'((exists (select 1 from "shops" where (("shops"."id" = "shop_tools"."shop_id") and (((("shops"."deleted_at" is null)) and ("shops"."tenant_id" = $1)))))) ' +
					'and (exists (select 1 from "tools" where (("tools"."id" = "shop_tools"."tool_id") and (("tools"."deleted_at" is null))))))',
			);
			expect(out.params).toEqual([T1]);
		});
	});

	it('renders against an aliased root (RQBv2 aliases it), each end by its real name', async () => {
		await asT1(async () => {
			const { sql } = render(scopeFilter(alias(shopTools, 'd1'), link, 'parts.shopTools'));
			expect(sql).toContain('"shops"."id" = "d1"."shop_id"');
			expect(sql).toContain('"tools"."id" = "d1"."tool_id"');
			expect(sql).not.toContain('"shop_tools"');
		});
	});

	it('withoutLifecycle (a by-pair write) drops the soft delete of every end and keeps its tenant', async () => {
		await asT1(async () => {
			expect(render(scopeFilter(shopTools, withoutLifecycle(link), 'shop_tools')).sql).toBe(
				'exists (select 1 from "shops" where (("shops"."id" = "shop_tools"."shop_id") and ("shops"."tenant_id" = $1)))',
			);
		});
	});

	it("a strict end with no requester throws, naming the read, as that end's own read does", () => {
		expect(() => scopeFilter(shopTools, link, 'parts.shopTools')).toThrow(/No requester context active/);
	});

	it('a link with a scoped end is not unscoped', () => {
		expect(isUnscoped(link)).toBe(false);
	});
});

describe('seenThrough — a person is seen through a membership (PEOPLE-1)', () => {
	const people = pgTable('users', { id: uuid('id').primaryKey(), deletedAt: timestamp('deleted_at') });
	const memberships = pgTable('memberships', {
		workspaceId: uuid('workspace_id').notNull(),
		userId: uuid('user_id').notNull(),
		deletedAt: timestamp('deleted_at'),
	});
	const membership = { tenantScoped: true, tenantColumn: 'workspaceId', softDelete: true, userTracking: false } as const;
	const person: ScopeConfig = { ...cfg({ softDelete: true }), seenThrough: { table: memberships, key: 'userId', scope: membership } };
	const W1 = '11111111-1111-4111-8111-111111111111';
	const asked = (requester: Parameters<typeof withRequester>[0], scope: ScopeConfig = person) =>
		withRequester(requester, async () => render(scopeFilter(alias(people, 'd1'), scope, 'purchases.paidBy')));
	const MEMBER =
		'exists (select 1 from "memberships" where (("memberships"."user_id" = "d1"."id") and ((("memberships"."deleted_at" is null) and ("memberships"."workspace_id" = $1)))))';

	it('one EXISTS on the membership in the workspace named, or oneself, after the row’s own guards', async () => {
		const { sql, params } = await asked({ userId: 'u1', tenantId: W1 });
		const plain = (text: string) => text.replace(/[()]/g, '');
		expect(plain(sql)).toBe(plain(`"d1"."deleted_at" is null and ${MEMBER} or "d1"."id" = $2`));
		expect(params).toEqual([W1, 'u1']);
		// The `or` is inside one conjunct: it can't widen the soft delete beside it.
		expect(sql).toMatch(/^\(+"d1"\."deleted_at" is null\)* and \(+exists/);
	});

	it('a job and a key with no person have no "or oneself"', async () => {
		for (const requester of [{ userId: 'system', tenantId: W1 }, { roles: ['importer'], tenantId: W1 }]) {
			expect((await asked(requester)).sql).not.toContain('"d1"."id" = $2');
		}
	});

	it('withoutLifecycle drops the person’s soft delete and keeps the membership’s: who left stays gone', async () => {
		const { sql } = await asked({ userId: 'u1', tenantId: W1 }, withoutLifecycle(person));
		expect(sql).not.toContain('"d1"."deleted_at"');
		expect(sql).toContain('"memberships"."deleted_at" is null');
	});

	it('is not unscoped, also with nothing else on', () => {
		expect(isUnscoped({ ...cfg(), seenThrough: person.seenThrough })).toBe(false);
	});

	it('with no requester it throws, naming the relation', () => {
		expect(() => scopeFilter(people, person, 'purchases.paidBy')).toThrow(/purchases\.paidBy: No requester context active/);
	});
});
