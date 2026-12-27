/**
 * `tokens.ts` and `feed-token.ts` (SYNC-2): what a caller gets a token for, what the token says, and which tokens open.
 */
import { describe, expect, it } from 'bun:test';
import { decodeJwt, decodeProtectedHeader, SignJWT, UnsecuredJWT } from 'jose';
import { pgTable, timestamp, uuid } from 'drizzle-orm/pg-core';

import { tableScope, UNSCOPED, type ScopeConfig } from '../../../../runtime/base-classes/scope-filters';
import type { RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { errorBody, isAppError } from '../../../../runtime/errors';
import { consoleLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';
import { feedSigner, feedVerifier, type SignedShape } from '../../../../runtime/sync/feed-token';
import { createFeedMint, mintFeeds, requestedFeeds, type Feeds, type SignedIn } from '../../../../runtime/sync/tokens';

/** Long enough for HS512 too, so a token signed with it and that algorithm is refused for the algorithm alone. */
const SECRET = 'a-secret-of-thirty-two-bytes-or-more'.repeat(2);
const NOW = new Date('2026-01-01T00:00:00Z');
const TENANT = '11111111-1111-4111-8111-111111111111';
const MEMBER: SignedIn = { userId: 'user-1', tenantId: TENANT };

const tasks = pgTable('app_tasks', { id: uuid('id').primaryKey(), workspaceId: uuid('workspace_id').notNull(), deletedAt: timestamp('deleted_at') });
const labels = pgTable('app_labels', { id: uuid('id').primaryKey() });
const TENANT_SCOPED = { ...UNSCOPED, tenantScoped: true, tenantColumn: 'workspaceId' } as ScopeConfig;

const FEEDS = {
	tasks: { id: 'tasks', scope: tableScope(tasks, { ...TENANT_SCOPED, softDelete: true } as ScopeConfig), columns: ['id', 'workspace_id'], load: 'on_demand', permissions: ['task.read'] },
	labels: { id: 'labels', scope: tableScope(labels, UNSCOPED), columns: ['id'], load: 'whole', permissions: ['label.read'] },
	// One person's rows: SYNC-1 gives such an entity no feed. If one is here all the same, nobody gets it.
	drafts: { id: 'drafts', scope: tableScope(tasks, { ...TENANT_SCOPED, userTracking: true } as ScopeConfig), columns: ['id'], load: 'whole', permissions: ['draft.read'] },
} as const satisfies Feeds;

const signer = feedSigner(SECRET);
const verifier = feedVerifier(SECRET);
const mint = (ids: readonly string[], requester: SignedIn = MEMBER) => mintFeeds({ feeds: FEEDS, ids, requester, signer, now: NOW });

/** The body of the application error a call throws. */
async function refusalOf(run: () => unknown): Promise<Record<string, unknown>> {
	try {
		await run();
	} catch (error) {
		if (!isAppError(error)) throw error;
		return { ...errorBody(error) };
	}
	throw new Error('nothing was refused');
}

describe('mintFeeds: every feed asked for is answered once', () => {
	it('a token for each the caller may read, a reason for each they may not', async () => {
		const warned: unknown[] = [];
		setLoggerFactory(() => ({ ...consoleLoggerFactory('sync'), warn: (message) => warned.push(message) }));
		const ids = ['tasks', 'labels', 'drafts', 'nothing', 'constructor', '__proto__'];
		const { tokens, refused } = await mint(ids);
		setLoggerFactory(consoleLoggerFactory);
		expect(Object.keys(tokens)).toEqual(['tasks', 'labels']);
		expect(Object.fromEntries(Object.entries(refused).map(([id, r]) => [id, r.reason]))).toEqual({
			drafts: 'not_available',
			nothing: 'unknown_feed',
			constructor: 'unknown_feed',
			['__proto__']: 'unknown_feed',
		});
		expect([...Object.keys(tokens), ...Object.keys(refused)].sort()).toEqual([...ids].sort());
		// The caller can't fix that one, so the server says which and why.
		expect(warned).toEqual([expect.stringContaining('drafts: no feed')]);
	});

	it('a caller with no one workspace gets the feeds whose rows belong to none, and no other', async () => {
		for (const requester of [{ userId: 'user-1' }, { userId: 'user-1', tenantId: null }, { ...MEMBER, tenantScope: 'all' }] as SignedIn[]) {
			const { tokens, refused } = await mint(['tasks', 'labels'], requester);
			expect(Object.keys(tokens)).toEqual(['labels']);
			expect(refused).toEqual({ tasks: { reason: 'workspace_required', message: expect.any(String) } });
		}
	});

	it("a family base whose kind has an owner: the signed rule leaves out what the owner hides, and there is none when the owner is one person's (FAM-2)", async () => {
		const handouts = pgTable('app_handouts', { id: uuid('id').primaryKey(), courseId: uuid('course_id').notNull() });
		const courses = pgTable('app_courses', { id: uuid('id').primaryKey(), deletedAt: timestamp('deleted_at'), userId: uuid('user_id') });
		const materials = (course: Partial<ScopeConfig>) => {
			const children = [{ table: handouts, ownerScope: { table: courses, key: 'courseId', scope: { ...UNSCOPED, softDelete: true, ...course } as ScopeConfig } }];
			return { materials: { id: 'materials', scope: tableScope(tasks, { ...TENANT_SCOPED, children } as ScopeConfig), columns: ['id'], load: 'whole', permissions: [] } } as Feeds;
		};
		const open = (feeds: Feeds) => mintFeeds({ feeds, ids: ['materials'], requester: MEMBER, signer, now: NOW });

		const { tokens } = await open(materials({}));
		expect(decodeJwt<{ shape: SignedShape }>(tokens.materials!.token).shape.where).toBe(
			'"workspace_id" = $1 AND "id" NOT IN (SELECT "id" FROM "app_handouts" WHERE NOT ("course_id" IN (SELECT "id" FROM "app_courses" WHERE "deleted_at" IS NULL)))',
		);
		const personal = await open(materials({ userTracking: true }));
		expect(personal.tokens).toEqual({});
		expect(personal.refused).toMatchObject({ materials: { reason: 'not_available' } });
	});

	it('an app with no feeds refuses every name', async () => {
		const { tokens, refused } = await mintFeeds({ feeds: {}, ids: ['tasks', 'labels'], requester: MEMBER, signer, now: NOW });
		expect(tokens).toEqual({});
		expect(Object.values(refused).map((r) => r.reason)).toEqual(['unknown_feed', 'unknown_feed']);
	});

	it('nobody signed in is a 401, before anything is read from the request', async () => {
		const run = createFeedMint({ feeds: FEEDS, signer });
		expect(await refusalOf(() => run({ feeds: 'not even a list' }, undefined))).toMatchObject({ statusCode: 401, code: 'unauthenticated' });
	});

	it('a requester that names nobody is nobody, for a feed whose rows belong to no workspace too', async () => {
		const run = createFeedMint({ feeds: FEEDS, signer });
		// An app may set a requester for every request: this is what a visitor's looks like.
		for (const requester of [{}, { userId: undefined }, { userId: '' }, { tenantId: TENANT }, { tenantId: null }] as RequesterContext[]) {
			expect(await refusalOf(() => run({ feeds: ['labels'] }, requester))).toMatchObject({ statusCode: 401, code: 'unauthenticated' });
		}
		expect(Object.keys((await run({ feeds: ['labels'] }, { userId: 'user-1' })).tokens)).toEqual(['labels']);
	});

	it('refuses a list that is empty, too long, repeats a feed or is no list', async () => {
		const many = Array.from({ length: 101 }, (_, i) => `feed${i}`);
		for (const body of [{ feeds: [] }, { feeds: many }, { feeds: ['tasks', 'tasks'] }, { feeds: 'tasks' }, { feeds: [''] }, {}, null, ['tasks'], { feeds: ['tasks'], where: 'x' }]) {
			expect(await refusalOf(() => requestedFeeds(body))).toMatchObject({ statusCode: 400, code: 'bad_feed_list' });
		}
		expect(requestedFeeds({ feeds: many.slice(1) })).toHaveLength(100);
	});
});

describe('the token', () => {
	it('holds the resolved rule and the columns, and what a subset may name only when the feed is on demand', async () => {
		const { tokens } = await mint(['tasks', 'labels']);
		expect(decodeProtectedHeader(tokens.tasks!.token)).toEqual({ alg: 'HS256', typ: 'JWT' });
		expect(decodeJwt(tokens.tasks!.token)).toEqual({
			iss: 'codegen-sync',
			sub: 'tasks',
			iat: NOW.getTime() / 1000,
			exp: NOW.getTime() / 1000 + 1800,
			shape: {
				table: '"app_tasks"',
				where: '"deleted_at" IS NULL AND "workspace_id" = $1',
				params: { '1': TENANT },
				columns: ['id', 'workspace_id'],
				queryableColumns: ['id', 'workspace_id'],
			},
		});
		expect(decodeJwt(tokens.labels!.token)['shape']).toEqual({ table: '"app_labels"', where: null, params: {}, columns: ['id'] });
		expect(tokens.tasks!.expiresAt).toBe('2026-01-01T00:30:00.000Z');
	});

	it('comes with a URL that names the feed, and neither the caller nor the workspace', async () => {
		const url = async (requester: SignedIn, id = 'tasks') => (await mint([id], requester)).tokens[id]!.url;
		const one = await url(MEMBER);
		expect(one).toMatch(/^\/sync\/shape\?feed=tasks&u=[\w-]{16}&d=[\w-]{16}$/);
		expect(one).not.toContain('user-1');
		expect(one).not.toContain(TENANT);
		// Two callers, and two rules of one caller, never share an entry in a browser's cache.
		expect(await url(MEMBER)).toBe(one);
		expect(await url({ ...MEMBER, userId: 'user-2' })).not.toBe(one);
		expect(await url({ ...MEMBER, tenantId: TENANT.replace('1', '2') })).not.toBe(one);
	});
});

describe('which tokens open', () => {
	const shape: SignedShape = { table: '"t"', where: null, params: {}, columns: ['id'] };
	const key = (secret = SECRET) => new TextEncoder().encode(secret);
	const jwt = (claims: Record<string, unknown> = { shape }) =>
		new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuer('codegen-sync').setSubject('t').setIssuedAt(NOW).setExpirationTime('30m');
	const codeOf = async (token: string, now = NOW) => (await refusalOf(() => verifier.open(token, now)))['code'];

	it('the one this secret signed, until it expires', async () => {
		const { token } = await signer.sign('t', shape, NOW);
		expect(await verifier.open(token, new Date(NOW.getTime() + 1_799_000))).toEqual({ feed: 't', shape, expiresAt: new Date(NOW.getTime() + 1_800_000) });
		expect(await codeOf(token, new Date(NOW.getTime() + 1_800_000))).toBe('token_expired');
	});

	it('no other: another secret, no algorithm, another algorithm, another issuer, a missing claim, text', async () => {
		const at = NOW.getTime() / 1000;
		const sign = (claims: Record<string, unknown>, alg = 'HS256', secret = SECRET) => new SignJWT(claims).setProtectedHeader({ alg }).sign(key(secret));
		const good = { iss: 'codegen-sync', sub: 't', iat: at, exp: at + 1800, shape };
		expect((await verifier.open(await sign(good), NOW)).feed).toBe('t');
		const { iat: _iat, ...noIssuedAt } = good;
		const { exp: _exp, ...noExpiry } = good;
		const { sub: _sub, ...noFeed } = good;
		for (const [why, token] of Object.entries({
			'another secret': await sign(good, 'HS256', `${SECRET}!`),
			'no algorithm': new UnsecuredJWT(good).encode(),
			'another algorithm': await sign(good, 'HS512'),
			'another issuer': await sign({ ...good, iss: 'someone' }),
			'no issue time': await sign(noIssuedAt),
			'no expiry': await sign(noExpiry),
			'no feed': await sign(noFeed),
			'an expired one from another secret': await sign({ ...good, exp: at - 1 }, 'HS256', `${SECRET}!`),
			text: 'not.a.token',
			nothing: '',
		})) {
			expect([why, await codeOf(token)]).toEqual([why, 'token_invalid']);
		}
	});

	it('not one whose rule is not all there: absent is never read as "no filter"', async () => {
		const { where: _where, ...noWhere } = shape;
		const { columns: _columns, ...noColumns } = shape;
		for (const broken of [undefined, null, {}, noWhere, noColumns, { ...shape, where: '' }, { ...shape, columns: [] }, { ...shape, params: { x: '1' } }, { ...shape, params: { 1: 2 } }, { ...shape, limit: 1 }]) {
			expect(await codeOf(await jwt({ shape: broken }).sign(key()))).toBe('token_invalid');
		}
	});

	it('a secret under 32 bytes signs and opens nothing', () => {
		for (const make of [feedSigner, feedVerifier]) {
			expect(() => make('x'.repeat(31))).toThrow('expected at least 32 bytes, got 31');
			expect(() => make('')).toThrow('expected at least 32 bytes');
			expect(() => make('x'.repeat(32))).not.toThrow();
		}
	});
});
