/**
 * PEOPLE-1 against real Postgres: a person is seen through a membership in the workspace a request names, on every way a
 * row is read, and a write may name only somebody its writer sees.
 *
 * Ann, Bob and Eve are in the first workspace; Cy and Eve are in the second. Dan left the first: his membership is there,
 * deleted (`soft_delete`), which is what shows that turning a lifecycle off doesn't bring him back. Staff is in none.
 *
 * The tables are this file's own, in a schema of their own, and the repositories are written by hand in the shape the
 * generator prints (`behaviors.seenThrough`, `behaviors.references`), so what is held here is the runtime.
 *
 * It needs the scaffold's database and nothing the scaffold generates. With no database it fails: it has no skip, so it
 * can't pass without having run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { defineRelations, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';

import { BaseRepository, type BehaviorConfig } from '../../../runtime/base-classes/base-repository';
import { OutOfScopeWriteError } from '../../../runtime/base-classes/inheritance';
import { IntegratedEntityRepository } from '../../../runtime/base-classes/integrated-entity-repository';
import type { IntegrationUpsertConfig } from '../../../runtime/base-classes/integration-upsert-config';
import { hopScope, type LinkEnd, type ScopeConfig, type SeenThrough, tableScope } from '../../../runtime/base-classes/scope-filters';
import { scopedClient } from '../../../runtime/base-classes/scoped-client';
import {
	fromSignIn,
	NOBODY,
	type RequesterContext,
	systemActor,
	withAllTenants,
	withNoRequester,
	withRequester,
	withTenantScope,
} from '../../../runtime/base-classes/tenant-context';
import { constraintViolationBody, constraintViolationOf, MissingReferenceError, personNotMember } from '../../../runtime/db-constraint-errors';
import { knownErrorAnswer } from '../../../runtime/known-errors';
import { FeedRefusedError, feedRule } from '../../../runtime/sync/feed-rule';
import { scaffoldDatabaseUrl } from '../harness-env';

// ---------------------------------------------------------------------------
// The tables
// ---------------------------------------------------------------------------

const s = pgSchema('people_seen');
const id = () => uuid('id').primaryKey().defaultRandom();
const users = s.table('users', { id: id(), email: text('email').notNull(), displayName: text('display_name'), deletedAt: timestamp('deleted_at', { withTimezone: true }) });
const members = s.table('members', { id: id(), workspaceId: uuid('workspace_id').notNull(), userId: uuid('user_id').notNull(), deletedAt: timestamp('deleted_at', { withTimezone: true }) });
/** A kind of a person, and a part of one. */
const drivers = s.table('drivers', { id: uuid('id').primaryKey(), licence: text('licence') });
const badges = s.table('badges', { id: id(), userId: uuid('user_id').notNull(), title: text('title') });
const purchases = s.table('purchases', {
	id: id(),
	workspaceId: uuid('workspace_id').notNull(),
	code: text('code').notNull(),
	title: text('title'),
	paidById: uuid('paid_by_id'),
	externalId: text('external_id'),
	provider: text('provider'),
});
/** In no workspace, and it names a person. */
const memos = s.table('memos', { id: id(), title: text('title'), aboutId: uuid('about_id') });

const DDL = `
DROP SCHEMA IF EXISTS people_seen CASCADE;
CREATE SCHEMA people_seen;
SET search_path TO people_seen;
CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL UNIQUE, display_name text, deleted_at timestamptz);
CREATE TABLE members (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users, deleted_at timestamptz, UNIQUE (workspace_id, user_id));
CREATE TABLE drivers (id uuid PRIMARY KEY REFERENCES users, licence text);
CREATE TABLE badges (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users, title text);
CREATE TABLE purchases (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, code text NOT NULL, title text, paid_by_id uuid REFERENCES users, external_id text, provider text,
  UNIQUE (workspace_id, code), UNIQUE (workspace_id, provider, external_id));
CREATE TABLE memos (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text, about_id uuid REFERENCES users);
`;

// ---------------------------------------------------------------------------
// The scopes, as the manifest prints them
// ---------------------------------------------------------------------------

const none = { tenantScoped: false, softDelete: false, userTracking: false } as const;
const inWorkspace = { tenantScoped: true, tenantColumn: 'workspaceId', softDelete: false, userTracking: false } as const;
const MEMBERS_SCOPE = tableScope(members, { ...inWorkspace, softDelete: true });
/** As identity's `user`: nothing but the membership narrows it, so a client that doesn't know the key leaves it open. */
const USERS_SCOPE = tableScope(users, {
	...none,
	seenThrough: { table: members, key: 'userId', scope: { ...inWorkspace, softDelete: true } },
});
const seenThrough: SeenThrough = USERS_SCOPE.seenThrough!;
const ofUser = { table: users, key: 'userId', scope: USERS_SCOPE as ScopeConfig };
const DRIVERS_SCOPE = tableScope(drivers, { ...none, baseScope: { table: users, scope: USERS_SCOPE } });
const BADGES_SCOPE = tableScope(badges, { ...none, ownerScope: ofUser });
const PURCHASES_SCOPE = tableScope(purchases, inWorkspace);
const SCOPES = {
	users: USERS_SCOPE,
	members: MEMBERS_SCOPE,
	drivers: DRIVERS_SCOPE,
	badges: BADGES_SCOPE,
	purchases: PURCHASES_SCOPE,
	memos: tableScope(memos, none),
};
const PAID_BY: LinkEnd = { table: users, key: 'paidById', scope: USERS_SCOPE };
const schema = { users, members, drivers, badges, purchases, memos };
const relations = defineRelations(schema, (r) => ({
	purchases: {
		paidBy: r.one.users({
			from: r.purchases.paidById,
			to: r.users.id,
			optional: true,
			where: { RAW: (t: any) => hopScope(t, USERS_SCOPE, 'purchases.paidBy') },
		}),
	},
}));

// ---------------------------------------------------------------------------
// The repositories, as generated
// ---------------------------------------------------------------------------

type Row = Record<string, any>;
class Users extends BaseRepository<Row, typeof users, any> {
	protected readonly table = users;
	protected override readonly behaviors: BehaviorConfig = { timestamps: false, ...none, seenThrough };
	upsertOne(row: Row) {
		return this.upsertRow(row, { conflictTarget: ['email'] });
	}
}
class Members extends BaseRepository<Row, typeof members, any> {
	protected readonly table = members;
	// The key that `seen_through` reads is asked the person's scope without it, and nothing is left: no `references` (spec, section 2).
	protected override readonly behaviors: BehaviorConfig = { timestamps: false, ...inWorkspace, softDelete: true };
}
class Drivers extends BaseRepository<Row, typeof drivers, any> {
	protected readonly table = drivers;
	protected override readonly behaviors: BehaviorConfig = { timestamps: false, ...none, baseScope: DRIVERS_SCOPE.baseScope };
}
class Badges extends BaseRepository<Row, typeof badges, any> {
	protected readonly table = badges;
	protected override readonly behaviors: BehaviorConfig = { timestamps: false, ...none, ownerScope: BADGES_SCOPE.ownerScope };
}
class Purchases extends BaseRepository<Row, typeof purchases, any> {
	protected readonly table = purchases;
	protected override readonly behaviors: BehaviorConfig = { timestamps: false, ...inWorkspace, references: [PAID_BY] };
	upsertOne(row: Row) {
		return this.upsertRow(row, { conflictTarget: ['code'] });
	}
	upsertEach(rows: Row[]) {
		return this.upsertRows(rows, { conflictTarget: ['code'] });
	}
}
class SyncedPurchases extends IntegratedEntityRepository<Row, typeof purchases, any, Row, Row> {
	protected readonly table = purchases;
	protected override readonly behaviors: BehaviorConfig = { timestamps: false, ...inWorkspace, references: [PAID_BY] };
	protected override readonly integrationConfig: IntegrationUpsertConfig = {
		conflictTarget: ['provider', 'externalId'],
		writeColumns: ['code', 'title'],
		fkResolvers: [],
		localFks: [{ column: 'paidById' }],
		projectionColumns: ['id', 'title', 'paidById'],
		softDelete: false,
		eav: false,
	};
}
class Memos extends BaseRepository<Row, typeof memos, any> {
	protected readonly table = memos;
	protected override readonly behaviors: BehaviorConfig = {
		timestamps: false,
		...none,
		references: [{ table: users, key: 'aboutId', scope: USERS_SCOPE }],
	};
}

// ---------------------------------------------------------------------------
// Who asks
// ---------------------------------------------------------------------------

const uid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const [ann, bob, cy, dan, eve, staff] = [1, 2, 3, 4, 5, 6].map(uid) as [string, string, string, string, string, string];
const NAMES: Record<string, string> = { [ann]: 'Ann', [bob]: 'Bob', [cy]: 'Cy', [dan]: 'Dan', [eve]: 'Eve', [staff]: 'Staff' };
const EVERYBODY = ['Ann', 'Bob', 'Cy', 'Dan', 'Eve', 'Staff'];
const FIRST = '11111111-1111-4111-8111-111111111111';
const SECOND = '22222222-2222-4222-8222-222222222222';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';
const inFirst = (userId: string, more: Partial<RequesterContext> = {}): RequesterContext => ({ userId, tenantId: FIRST, ...more });

let pool: Pool;
let db: any;
let usersRepo: Users;
let membersRepo: Members;
let driversRepo: Drivers;
let badgesRepo: Badges;
let purchasesRepo: Purchases;
let syncedRepo: SyncedPurchases;
let memosRepo: Memos;

const as = <T>(requester: RequesterContext, fn: () => Promise<T>): Promise<T> => withRequester(requester, fn);
const named = (rows: readonly { id: string }[]) => rows.map((row) => NAMES[row.id] ?? row.id).sort();

beforeAll(async () => {
	pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
	await pool.query(DDL);
	db = scopedClient(drizzle({ client: pool, relations }) as any, SCOPES as any);
	usersRepo = new Users(db);
	membersRepo = new Members(db);
	driversRepo = new Drivers(db);
	badgesRepo = new Badges(db);
	purchasesRepo = new Purchases(db);
	syncedRepo = new SyncedPurchases(db);
	memosRepo = new Memos(db);
});
afterAll(async () => {
	await pool.query('DROP SCHEMA IF EXISTS people_seen CASCADE');
	await pool.end();
});

/** One purchase each person paid, in the first workspace, coded by their name; and a badge and a licence each. */
beforeEach(async () => {
	await pool.query('TRUNCATE people_seen.users, people_seen.members, people_seen.drivers, people_seen.badges, people_seen.purchases, people_seen.memos');
	for (const [person, name] of Object.entries(NAMES)) {
		await pool.query('INSERT INTO people_seen.users (id, email, display_name) VALUES ($1, $2, $3)', [person, `${name.toLowerCase()}@example.test`, name]);
		await pool.query('INSERT INTO people_seen.drivers (id, licence) VALUES ($1, $2)', [person, name]);
		await pool.query('INSERT INTO people_seen.badges (user_id, title) VALUES ($1, $2)', [person, name]);
		await pool.query('INSERT INTO people_seen.purchases (workspace_id, code, paid_by_id) VALUES ($1, $2, $3)', [FIRST, name, person]);
	}
	for (const [workspace, person] of [[FIRST, ann], [FIRST, bob], [FIRST, eve], [SECOND, cy], [SECOND, eve]]) {
		await pool.query('INSERT INTO people_seen.members (workspace_id, user_id) VALUES ($1, $2)', [workspace, person]);
	}
	await pool.query('INSERT INTO people_seen.members (workspace_id, user_id, deleted_at) VALUES ($1, $2, now())', [FIRST, dan]);
});

// ---------------------------------------------------------------------------
// Who sees whom
// ---------------------------------------------------------------------------

const MEMBERS_OF_FIRST = ['Ann', 'Bob', 'Eve'];
const WHO: readonly (readonly [string, RequesterContext, readonly string[]])[] = [
	['a member', inFirst(ann), MEMBERS_OF_FIRST],
	['Eve, who is in both, in the first', inFirst(eve), MEMBERS_OF_FIRST],
	['Eve, in the second', { userId: eve, tenantId: SECOND }, ['Cy', 'Eve']],
	['Dan, who left, with an old session', inFirst(dan), ['Ann', 'Bob', 'Dan', 'Eve']],
	['staff, a superuser who is no member', inFirst(staff, { scope: 'superuser' }), ['Ann', 'Bob', 'Eve', 'Staff']],
	["somebody of any scope: 'org', with a list of ids", inFirst(ann, { scope: 'org', orgUserIds: [cy, dan] }), MEMBERS_OF_FIRST],
	['a job for the workspace', systemActor(FIRST), MEMBERS_OF_FIRST],
	['a key with a role and no person, naming the workspace', { roles: ['importer'], tenantId: FIRST }, MEMBERS_OF_FIRST],
	['a key with a role and no person, naming none', { roles: ['importer'] }, []],
	['a boundary that names a workspace and nobody', { tenantId: FIRST }, []],
	['nobody', NOBODY, []],
	['a person who names no workspace', { userId: ann }, ['Ann']],
	["a person in the 'no workspace' partition", { userId: ann, tenantId: null }, ['Ann']],
	['a superuser who names no workspace', { userId: staff, scope: 'superuser' }, ['Staff']],
	["an 'org' reader who names no workspace", { userId: ann, scope: 'org', orgUserIds: [bob, cy] }, ['Ann']],
	['the app itself, naming none', systemActor(undefined), EVERYBODY],
	['the app itself as a sign-in runs', systemActor(null), EVERYBODY],
	['a sign-in that answers with the app itself: no mark comes along', fromSignIn(systemActor(null)), []],
];

describe('who sees whom', () => {
	for (const [who, requester, expected] of WHO) {
		test(`${who}: ${expected.join(', ') || 'nobody'}`, async () => {
			await as(requester, async () => {
				const all = Object.keys(NAMES);
				expect(named((await usersRepo.findByIds(all)) as any)).toEqual([...expected]);
				expect(named((await usersRepo.list()) as any)).toEqual([...expected]);
				expect(await usersRepo.count()).toBe(expected.length);
				// By hand on the client: the root scope alone.
				expect(named(await db.query.users.findMany())).toEqual([...expected]);
				// What follows a person: a kind of one, and a part of one.
				expect(named((await driversRepo.list()) as any)).toEqual([...expected]);
				expect(((await badgesRepo.list()) as Row[]).map((row) => row['title']).sort()).toEqual([...expected]);
			});
		});
	}

	/** The hop: every purchase is there, and its payer only where they are seen. Read past the purchase's own workspace scope. */
	test('over a hop: a payer who isn’t seen reads null, and the id stays', async () => {
		const payers = async (requester: RequesterContext) =>
			as(requester, async () => {
				const rows = await db.query.purchases.findMany({ with: { paidBy: { columns: { displayName: true } } } });
				expect(rows.every((row: Row) => row['paidById'] !== null)).toBe(true);
				return rows.length === 0 ? null : rows.map((row: Row) => row['paidBy']?.displayName ?? null).filter(Boolean).sort();
			});
		for (const [who, requester, expected] of WHO.filter(([, r]) => r.tenantId === FIRST)) {
			expect([who, await payers(requester)]).toEqual([who, [...expected]]);
		}
		expect(await as(inFirst(ann), () => withAllTenants(() => payers(inFirst(ann, { tenantScope: 'all' }))))).toEqual(EVERYBODY);
	});

	test('inside withAllTenants everybody, whoever asks; back to one workspace with withTenantScope', async () => {
		for (const requester of [inFirst(ann), { userId: ann }, NOBODY, systemActor(FIRST)]) {
			const [wide, narrow] = await as(requester, () =>
				withAllTenants(async () => [named((await usersRepo.list()) as any), await withTenantScope(SECOND, () => usersRepo.count())]),
			);
			expect(wide).toEqual(EVERYBODY);
			expect(narrow).toBeLessThan(EVERYBODY.length);
		}
	});

	test('with no requester every read of a person throws, and names who asked', async () => {
		await withNoRequester(async () => {
			await expect(usersRepo.list()).rejects.toThrow(/Users: No requester context active/);
			await expect(usersRepo.findById(ann)).rejects.toThrow(/No requester context active/);
			await expect((async () => db.query.users.findMany())()).rejects.toThrow(/No requester context active/);
			await expect(badgesRepo.list()).rejects.toThrow(/Badges: No requester context active/);
			await expect((async () => db.query.memos.findMany())()).resolves.toEqual([]);
		});
	});

	test('a scope that doesn’t say which workspace a membership is in is refused, never read as everybody', async () => {
		class Open extends Users {
			protected override readonly behaviors: BehaviorConfig = { timestamps: false, ...none, seenThrough: { ...seenThrough, scope: none } };
		}
		await as(inFirst(ann), async () => {
			await expect((async () => new Open(db).list())()).rejects.toThrow(/has to say which workspace/);
		});
	});

	test('a person whose own row is deleted is in nobody’s sight; the membership says nothing of that', async () => {
		class SoftDeleted extends Users {
			protected override readonly behaviors: BehaviorConfig = { timestamps: false, ...none, softDelete: true, seenThrough };
		}
		await pool.query('UPDATE people_seen.users SET deleted_at = now() WHERE id = $1', [bob]);
		expect(await as(inFirst(ann), async () => named((await new SoftDeleted(db).list()) as any))).toEqual(['Ann', 'Eve']);
	});
});

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** What a refused write answers over HTTP, the id taken out. */
async function refusal(write: () => Promise<unknown>, sent: string): Promise<unknown> {
	const error = await write().then(
		() => {
			throw new Error('it was written');
		},
		(e: unknown) => e,
	);
	const violation = constraintViolationOf(error);
	if (violation === null) throw error;
	return JSON.parse(JSON.stringify({ ...constraintViolationBody(violation), detail: violation.detail }).replaceAll(sent, '<id>'));
}

describe('a write that names a person', () => {
	test('Cy, Dan and an id of nobody are one refusal, on a create, an update and an upsert', async () => {
		const writes: ((who: string) => Promise<unknown>)[] = [
			(paidById) => purchasesRepo.create({ code: 'new', paidById } as any),
			(paidById) => purchasesRepo.upsertOne({ code: 'new', paidById }),
			(paidById) => purchasesRepo.upsertOne({ code: 'Bob', paidById }),
			async (paidById) => {
				const [row] = (await purchasesRepo.list()) as Row[];
				return purchasesRepo.update(row!['id'], { paidById: paidById === row!['paidById'] ? null : paidById } as any);
			},
		];
		for (const write of writes) {
			const answers = await Promise.all([cy, dan, UNKNOWN].map((who) => as(inFirst(ann), () => refusal(() => write(who), who))));
			expect(answers[0]).toMatchObject({ statusCode: 422, code: 'foreign_key_violation', fields: 'paidById' });
			expect(answers[1]).toEqual(answers[0]);
			expect(answers[2]).toEqual(answers[0]);
			expect(JSON.stringify(answers)).not.toMatch(/example\.test|Cy|Dan|membership/);
		}
		expect(await as(inFirst(ann), () => purchasesRepo.count())).toBe(6);
	});

	test('a rule finds the reason through the cause chain, the same for all three, with the row where the write knows it', async () => {
		const bobs = ((await as(inFirst(ann), () => purchasesRepo.list())) as Row[]).find((row) => row['code'] === 'Bob')!;
		for (const person of [cy, dan, UNKNOWN]) {
			const thrown = (write: () => Promise<unknown>) => as(inFirst(ann), () => write().then(() => null, (e: unknown) => new Error('the run', { cause: e })));
			const created = await thrown(() => purchasesRepo.create({ code: 'new', paidById: person } as any));
			expect(personNotMember(created)).toEqual({ person, row: null });
			expect(personNotMember(await thrown(() => purchasesRepo.upsertOne({ code: 'new', paidById: person })))).toEqual({ person, row: null });
			expect(personNotMember(await thrown(() => purchasesRepo.update(bobs['id'], { paidById: person } as any)))).toEqual({ person, row: bobs['id'] });
		}
		expect(personNotMember(new MissingReferenceError('project_id', UNKNOWN, 'projects'))).toBeNull();
	});

	test('and the answer over HTTP is the 422 of any key that names nothing, byte for byte', async () => {
		const plain = JSON.stringify(knownErrorAnswer(new MissingReferenceError('paid_by_id', UNKNOWN, 'users')));
		expect(plain).toContain('"statusCode":422');
		for (const person of [cy, dan, UNKNOWN]) {
			const thrown = await as(inFirst(ann), () => purchasesRepo.create({ code: 'new', paidById: person } as any).then(() => null, (e: unknown) => e));
			expect(personNotMember(thrown)).not.toBeNull();
			expect(JSON.stringify(knownErrorAnswer(thrown))).toBe(plain);
		}
	});

	test('whoever names the workspace may name its members: a person, a job, a key with a role and no person', async () => {
		for (const [i, requester] of [inFirst(ann), systemActor(FIRST), { roles: ['importer'], tenantId: FIRST }].entries()) {
			expect(await as(requester, () => purchasesRepo.create({ code: `n${i}`, paidById: bob } as any))).toMatchObject({ paidById: bob });
		}
		expect(await as({ tenantId: FIRST }, () => refusal(() => purchasesRepo.create({ code: 'x', paidById: bob } as any), bob))).toMatchObject({ statusCode: 422 });
	});

	test('staff who are no member may name themselves, and still no stranger', async () => {
		const asStaff = inFirst(staff, { scope: 'superuser' });
		expect(await as(asStaff, () => purchasesRepo.create({ code: 's', paidById: staff } as any))).toMatchObject({ paidById: staff });
		expect(await as(asStaff, () => refusal(() => purchasesRepo.create({ code: 't', paidById: cy } as any), cy))).toMatchObject({ statusCode: 422 });
	});

	test('a row whose payer left keeps them: another column, the whole row sent back, an upsert; a move to another stranger is refused', async () => {
		await as(inFirst(ann), async () => {
			const dans = ((await purchasesRepo.list()) as Row[]).find((row) => row['paidById'] === dan)!;
			expect(await purchasesRepo.update(dans['id'], { title: 'one' } as any)).toMatchObject({ title: 'one', paidById: dan });
			expect(await purchasesRepo.update(dans['id'], { ...dans, title: 'two' } as any)).toMatchObject({ title: 'two', paidById: dan });
			await purchasesRepo.upsertOne({ code: 'Dan', title: 'three', paidById: dan });
			expect(await refusal(() => purchasesRepo.update(dans['id'], { paidById: cy } as any), cy)).toMatchObject({ statusCode: 422 });
		});
	});

	test('an upsert that changes nothing of a row whose payer left is unchanged, not refused (IMPORT-1)', async () => {
		await as(inFirst(ann), async () => {
			const version = async () => (await pool.query(`SELECT xmin::text AS xmin FROM people_seen.purchases WHERE code = 'Dan'`)).rows[0].xmin;
			const before = await version();
			expect(await purchasesRepo.upsertOne({ code: 'Dan', paidById: dan })).toMatchObject({ created: false, changed: false, row: { paidById: dan } });
			const written = await purchasesRepo.upsertEach([{ code: 'Ann', paidById: ann }, { code: 'Dan', paidById: dan }]);
			expect(written.map(({ changed }) => changed)).toEqual([false, false]);
			expect(await version()).toBe(before);
			expect(await refusal(() => purchasesRepo.upsertOne({ code: 'Dan', paidById: cy }), cy)).toMatchObject({ statusCode: 422 });
		});
	});

	test('with no requester a write that names somebody throws, on a table with no scope of its own too', async () => {
		await withNoRequester(async () => {
			await expect(memosRepo.create({ title: 'x', aboutId: bob } as any)).rejects.toThrow(/Memos\.aboutId: No requester context active/);
			expect(await memosRepo.create({ title: 'x' } as any)).toMatchObject({ aboutId: null });
		});
	});

	test('the membership’s own key isn’t asked who is seen: a first member, somebody from elsewhere; an id of nobody is refused', async () => {
		const third = '33333333-3333-4333-8333-333333333333';
		await as({ userId: ann, tenantId: third }, async () => {
			await membersRepo.create({ userId: ann } as any);
			await membersRepo.create({ userId: cy } as any);
			expect(named((await usersRepo.list()) as any)).toEqual(['Ann', 'Cy']);
			expect(await refusal(() => membersRepo.create({ userId: UNKNOWN } as any), UNKNOWN)).toMatchObject({ statusCode: 422 });
		});
	});

	test('somebody who comes back is seen again, their purchase too', async () => {
		await pool.query('UPDATE people_seen.members SET deleted_at = NULL WHERE user_id = $1', [dan]);
		expect(await as(inFirst(ann), async () => named((await usersRepo.list()) as any))).toContain('Dan');
	});
});

describe('a write to the person', () => {
	test('by id: somebody unseen is not there; inside withAllTenants they are', async () => {
		await as(inFirst(ann), async () => {
			for (const who of [cy, dan]) expect(await usersRepo.update(who, { displayName: 'x' } as any)).toBeNull();
			// A delete that reached them would be refused by their membership's key, so null says that it did not.
			for (const who of [cy, dan]) expect(await usersRepo.delete(who)).toBeNull();
			expect(await usersRepo.update(ann, { displayName: 'Ann A.' } as any)).toMatchObject({ displayName: 'Ann A.' });
			expect(await withAllTenants(() => usersRepo.update(cy, { displayName: 'Cy C.' } as any))).toMatchObject({ displayName: 'Cy C.' });
		});
		const { rows } = await pool.query('SELECT count(*)::int AS n FROM people_seen.users WHERE id = ANY($1)', [[cy, dan]]);
		expect(rows[0].n).toBe(2);
	});

	test('an upsert by the email of somebody unseen is refused, and their row is as it was', async () => {
		for (const [who, email] of [[cy, 'cy@example.test'], [dan, 'dan@example.test']] as const) {
			await expect(as(inFirst(bob), () => usersRepo.upsertOne({ email, displayName: 'taken' }))).rejects.toThrow(OutOfScopeWriteError);
			const { rows } = await pool.query('SELECT display_name FROM people_seen.users WHERE id = $1', [who]);
			expect(rows).toEqual([{ display_name: NAMES[who] }]);
		}
		expect(await as(inFirst(bob), () => usersRepo.upsertOne({ email: 'ann@example.test', displayName: 'Ann B.' }))).toMatchObject({ created: false, row: { id: ann } });
	});

	test('signing in twice, as the app itself: the second finds the first one’s row', async () => {
		const signIn = (email: string) =>
			as(systemActor(null), async () => {
				const [there] = (await usersRepo.list({ where: (t: any) => sql`${t.email} = ${email}` } as any)) as Row[];
				return there ?? ((await usersRepo.create({ email } as any)) as Row);
			});
		const first = await signIn('new@example.test');
		expect((await signIn('new@example.test'))['id']).toBe(first['id']);
	});
});

// ---------------------------------------------------------------------------
// A sync, by local ids
// ---------------------------------------------------------------------------

describe('a sync into the workspace', () => {
	const sync = (row: Row) => as(systemActor(FIRST), () => syncedRepo.integrationUpsertOne(row, 'shop'));

	test('a new row for somebody who left is refused, and the message says who and why', async () => {
		const failed = await sync({ externalId: 'e1', code: 'e1', paidById: dan }).catch((e: unknown) => e as Error);
		expect((failed as Error).message).toBe(
			`paid_by_id names ${dan}, who isn't among the people this write may name: they left, never had a row in "members" here, or the id is nobody's.`,
		);
		expect(personNotMember(failed)).toEqual({ person: dan, row: 'e1' });
		// The next item goes on.
		expect(await sync({ externalId: 'e2', code: 'e2', paidById: bob })).toMatchObject({ paidById: bob });
	});

	test('a row that has them already is still updated, and keeps them', async () => {
		await pool.query("UPDATE people_seen.purchases SET external_id = 'd', provider = 'shop' WHERE paid_by_id = $1", [dan]);
		expect(await sync({ externalId: 'd', code: 'Dan', title: 'again', paidById: dan })).toMatchObject({ title: 'again', paidById: dan });
		expect(await sync({ externalId: 'd', code: 'Dan', title: 'no payer said' })).toMatchObject({ paidById: dan });
	});
});

// ---------------------------------------------------------------------------
// A feed
// ---------------------------------------------------------------------------

describe('a feed of what follows a person', () => {
	/** The rows Electric's rule holds, asked of Postgres itself. */
	const held = async (requester: RequesterContext) => {
		const { table, where, params } = feedRule(BADGES_SCOPE as any, requester, 'badges');
		const { rows } = await pool.query(`SELECT title FROM ${table} WHERE ${where ?? 'true'}`, Object.values(params));
		return rows.map((row) => row.title as string).sort();
	};

	test('it holds the workspace’s members’ rows, and none the repository doesn’t read', async () => {
		let compared = 0;
		for (const [who, requester] of WHO) {
			const read = await as(requester, async () => ((await badgesRepo.list()) as Row[]).map((row) => row['title'] as string));
			const inFeed = await held(requester).catch(() => null);
			if (inFeed === null) continue;
			compared += 1;
			expect([who, inFeed.filter((title) => !read.includes(title))]).toEqual([who, []]);
		}
		expect(compared).toBe(WHO.filter(([, r]) => r.tenantId && (r.userId || r.roles)).length);
		expect(await held(inFirst(ann))).toEqual(MEMBERS_OF_FIRST);
		// Themselves is a read's alone: narrower here, never wider.
		expect(await held(inFirst(staff))).toEqual(MEMBERS_OF_FIRST);
	});

	test('nobody has none, even with a workspace', async () => {
		await expect(held({ tenantId: FIRST })).rejects.toThrow(FeedRefusedError);
	});
});
