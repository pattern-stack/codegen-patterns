/**
 * `open-feed.ts` (SYNC-2): what one person may read of a feed now, why not, and what makes the feed their own.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { pgTable, timestamp, uuid } from 'drizzle-orm/pg-core';

import { TENANT_LEVEL } from '../../../../runtime/access/names';
import { tableScope, UNSCOPED, type ScopeConfig } from '../../../../runtime/base-classes/scope-filters';
import { SYSTEM_ACTOR_ID, systemActor, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { errorBody, isAppError } from '../../../../runtime/errors';
import { consoleLoggerFactory, setLoggerFactory } from '../../../../runtime/logger';
import { FEED_WINDOW_MS, openFeed, ownFeedWhere, signedIn, type Feeds, type OpenFeed, type SignedIn } from '../../../../runtime/sync/open-feed';

const NOW = new Date('2026-01-01T00:00:00Z');
const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
/** What the reader's roles grant them. */
const HOLDS = new Map(['task.read', 'label.read', 'draft.read', 'material.read'].map((p) => [p, new Set([TENANT_LEVEL])]));
const MEMBER: SignedIn = { grants: HOLDS, userId: 'user-1', tenantId: TENANT };

const tasks = pgTable('app_tasks', { id: uuid('id').primaryKey(), workspaceId: uuid('workspace_id').notNull(), deletedAt: timestamp('deleted_at') });
const labels = pgTable('app_labels', { id: uuid('id').primaryKey() });
const TENANT_SCOPED = { ...UNSCOPED, tenantScoped: true, tenantColumn: 'workspaceId' } as ScopeConfig;

const FEEDS = {
	tasks: { id: 'tasks', scope: tableScope(tasks, { ...TENANT_SCOPED, softDelete: true } as ScopeConfig), columns: ['id', 'workspace_id'], load: 'on_demand', permissions: ['task.read'] },
	labels: { id: 'labels', scope: tableScope(labels, UNSCOPED), columns: ['id'], load: 'whole', permissions: ['label.read'] },
	// One person's rows: SYNC-1 gives such an entity no feed. If one is here all the same, nobody gets it.
	drafts: { id: 'drafts', scope: tableScope(tasks, { ...TENANT_SCOPED, userTracking: true } as ScopeConfig), columns: ['id'], load: 'whole', permissions: ['draft.read'] },
} as const satisfies Feeds;

const open = (id: string, requester: SignedIn = MEMBER, now = NOW, feeds: Feeds = FEEDS) => openFeed({ feeds, id, requester, now });

/** The rule, and the mark beside it. Every `where` has one. */
function split({ where }: OpenFeed): { rule: string | null; mark: string } {
	const [, rule, mark, again] = /^(?:\((.*)\) AND )?'([\w-]{22})' = '([\w-]{22})'$/.exec(where) ?? [];
	expect(mark).toBeString();
	expect(again).toBe(mark!);
	return { rule: rule ?? null, mark: mark! };
}

function refusalOf(run: () => unknown): Record<string, unknown> {
	try {
		run();
	} catch (error) {
		if (!isAppError(error)) throw error;
		return { ...errorBody(error) };
	}
	throw new Error('nothing was refused');
}

afterEach(() => setLoggerFactory(consoleLoggerFactory));

describe('openFeed: the rule, now, for whoever asks', () => {
	it("the table, this workspace's rows, the columns, and by the load, the log and what a subset may name", () => {
		const feed = open('tasks');
		expect(split(feed).rule).toBe('"deleted_at" IS NULL AND "workspace_id" = $1');
		expect(feed).toEqual({ id: 'tasks', table: '"app_tasks"', where: feed.where, params: { 1: TENANT }, columns: ['id', 'workspace_id'], log: 'changes_only', queryableColumns: ['id', 'workspace_id'] });
		expect(open('tasks', { ...MEMBER, tenantId: OTHER_TENANT }).params).toEqual({ 1: OTHER_TENANT });
	});

	it('a feed with no rule: nothing but what makes it one of its own', () => {
		const feed = open('labels');
		expect(split(feed).rule).toBeNull();
		expect(feed).toEqual({ id: 'labels', table: '"app_labels"', where: feed.where, params: {}, columns: ['id'], log: 'full' });
	});

	it('refuses by a reason and a message: a feed there is none of, one that needs a workspace, one nobody can open', () => {
		for (const id of ['nothing', 'constructor', '__proto__', '']) {
			expect(refusalOf(() => open(id))).toEqual({ statusCode: 404, error: 'Not Found', code: 'unknown_feed', message: 'there is no such feed' });
		}
		expect(refusalOf(() => open('tasks', MEMBER, NOW, {}))).toMatchObject({ code: 'unknown_feed' });
		for (const requester of [{ grants: HOLDS, userId: 'user-1' }, { grants: HOLDS, userId: 'user-1', tenantId: null }, { ...MEMBER, tenantScope: 'all' }] as SignedIn[]) {
			expect(refusalOf(() => open('tasks', requester))).toEqual({
				statusCode: 400, error: 'Bad Request', code: 'workspace_required', message: 'its rows belong to a workspace: name the one workspace this request acts in',
			});
			// One whose rows belong to none is theirs all the same.
			expect(open('labels', requester).id).toBe('labels');
		}
		const warned: unknown[] = [];
		setLoggerFactory(() => ({ ...consoleLoggerFactory('sync'), warn: (message) => warned.push(message) }));
		expect(refusalOf(() => open('drafts'))).toEqual({ statusCode: 404, error: 'Not Found', code: 'not_available', message: 'it cannot be opened' });
		// The caller can't fix that one, so the server says which and why, and names nobody.
		expect(warned).toEqual([expect.stringContaining('drafts: no feed')]);
		expect(String(warned)).not.toMatch(new RegExp(`user-1|${TENANT}`));
	});

	it("a family base whose kind has an owner: the rule leaves out what the owner hides, and there is none when the owner is one person's (FAM-2)", () => {
		const handouts = pgTable('app_handouts', { id: uuid('id').primaryKey(), courseId: uuid('course_id').notNull() });
		const courses = pgTable('app_courses', { id: uuid('id').primaryKey(), deletedAt: timestamp('deleted_at'), userId: uuid('user_id') });
		const materials = (course: Partial<ScopeConfig>) => {
			const children = [{ table: handouts, ownerScope: { table: courses, key: 'courseId', scope: { ...UNSCOPED, softDelete: true, ...course } as ScopeConfig } }];
			return { materials: { id: 'materials', scope: tableScope(tasks, { ...TENANT_SCOPED, children } as ScopeConfig), columns: ['id'], load: 'whole', permissions: ['material.read'] } } as Feeds;
		};
		expect(split(open('materials', MEMBER, NOW, materials({}))).rule).toBe(
			'"workspace_id" = $1 AND "id" NOT IN (SELECT "id" FROM "app_handouts" WHERE NOT ("course_id" IN (SELECT "id" FROM "app_courses" WHERE "deleted_at" IS NULL)))',
		);
		expect(refusalOf(() => open('materials', MEMBER, NOW, materials({ userTracking: true })))).toMatchObject({ code: 'not_available' });
	});

	it('a crash is no refusal', () => {
		const broken = { tasks: { ...FEEDS.tasks, scope: { ...FEEDS.tasks.scope, tenantColumn: 'nope' } } } as unknown as Feeds;
		expect(() => refusalOf(() => open('tasks', MEMBER, NOW, broken))).toThrow(/nope/);
	});
});

describe('signedIn: only a person reads a feed', () => {
	it('a requester that names nobody is nobody, and so is what the app itself runs as', () => {
		// An app may set a requester for every request: a visitor's looks like one of these. And everybody who came in under the
		// app's own id, or under a blank one, would share one feed, with all that was deleted from it. A role is no person either.
		const blanks = [{ userId: '' }, { userId: ' ' }, { userId: '\t\n', tenantId: TENANT }, { userId: ' ', roles: ['member'] }, { roles: ['member'], tenantId: TENANT }];
		const nobodys = [undefined, {}, { userId: undefined }, ...blanks, { tenantId: TENANT }, { tenantId: null }, systemActor(TENANT), { userId: SYSTEM_ACTOR_ID }, { userId: 'system', tenantId: TENANT }];
		for (const requester of nobodys as (RequesterContext | undefined)[]) {
			expect(refusalOf(() => signedIn(requester))).toEqual({ statusCode: 401, error: 'Unauthorized', code: 'unauthenticated', message: 'sign in to open a feed' });
		}
		expect(signedIn(MEMBER)).toEqual(MEMBER);
	});
});

describe("a feed is one person's own, for a while", () => {
	const markOf = (requester: SignedIn = MEMBER, now = NOW, id = 'tasks') => split(open(id, requester, now)).mark;

	it("not a colleague's, whose rule is the same; not the same person's in another workspace; not another feed's", () => {
		const others = [
			markOf({ ...MEMBER, userId: 'user-2' }),
			markOf({ ...MEMBER, tenantId: OTHER_TENANT }),
			// A feed with no rule at all too.
			markOf(MEMBER, NOW, 'labels'),
			markOf({ ...MEMBER, userId: 'user-2' }, NOW, 'labels'),
			markOf({ grants: HOLDS, userId: 'user-1' }, NOW, 'labels'),
		];
		expect(new Set([markOf(), ...others]).size).toBe(6);
		expect(markOf()).toBe(markOf());
	});

	it('names neither the person nor the workspace', () => {
		for (const id of ['tasks', 'labels']) expect(JSON.stringify({ ...open(id), params: {} })).not.toMatch(new RegExp(`user-1|${TENANT}`));
	});

	it('turns every four hours, and at a time of its own for each person', () => {
		expect(FEED_WINDOW_MS).toBe(4 * 3_600_000);
		/** The minutes of a day at which this person's feed turns. */
		const turns = (userId: string) => {
			const marks = Array.from({ length: 1441 }, (_, i) => markOf({ ...MEMBER, userId }, new Date(NOW.getTime() + i * 60_000)));
			return marks.flatMap((mark, i) => (i > 0 && mark !== marks[i - 1] ? [i] : []));
		};
		const starts = new Set<number>();
		for (const userId of ['user-1', 'user-2', 'user-3', 'user-4']) {
			const at = turns(userId);
			expect(at).toHaveLength(6);
			expect(at.slice(1).map((minutes, i) => minutes - at[i]!)).toEqual([240, 240, 240, 240, 240]);
			starts.add(at[0]!);
		}
		expect(starts.size).toBe(4);
	});

	it('stands beside the whole rule, and is never text that could be anything else in SQL', () => {
		expect(ownFeedWhere('"a" = $1 OR "b" = $2', 'one-persons-own-mark_')).toBe(`("a" = $1 OR "b" = $2) AND 'one-persons-own-mark_' = 'one-persons-own-mark_'`);
		expect(ownFeedWhere(null, 'one-persons-own-mark_')).toBe(`'one-persons-own-mark_' = 'one-persons-own-mark_'`);
		for (const mark of [undefined, null, '', "' OR true --12345", 'a'.repeat(15), `${'a'.repeat(16)}\n`, 'é'.repeat(16)]) {
			expect(() => ownFeedWhere(null, mark as string)).toThrow("A feed's own mark holds letters");
		}
	});
});

describe('openFeed: the permission its service asks for (ACCESS-2c-2)', () => {
	const holding = (...held: [string, string][]): SignedIn => ({ ...MEMBER, roles: ['clerk'], grants: new Map(held.map(([p, level]) => [p, new Set([level])])) });
	const feedOf = (permissions: Feeds[string]['permissions']): Feeds => ({ labels: { ...FEEDS.labels, permissions } });

	it("without it: a 403 that names it, in a service's own words, whatever else is wrong with the feed", () => {
		const refusal = { statusCode: 403, error: 'Forbidden', code: 'not_granted', permission: 'label.read', message: "this needs the permission label.read, which the role clerk doesn't have: ask whoever manages access for a role that does" };
		expect(refusalOf(() => open('labels', holding(['task.read', TENANT_LEVEL])))).toEqual(refusal);
		expect(refusalOf(() => open('drafts', holding()))).toMatchObject({ code: 'not_granted', permission: 'draft.read' });
		expect(refusalOf(() => open('nothing', holding()))).toMatchObject({ code: 'unknown_feed' });
	});
	it('a grant for some of the rows is not enough: a feed sends every one', () => {
		expect(refusalOf(() => open('labels', holding(['label.read', 'own'])))).toMatchObject({ statusCode: 403, permission: 'label.read' });
	});
	it("a link's opens on either end's, and what goes together on all of it", () => {
		const link = feedOf(['a.read', 'b.read']);
		for (const p of ['a.read', 'b.read']) expect(open('labels', holding([p, TENANT_LEVEL]), NOW, link).id).toBe('labels');
		expect(refusalOf(() => open('labels', holding(), NOW, link))).toMatchObject({ permissions: ['a.read', 'b.read'] });
		const base = feedOf([['asset.read', 'image.read']]);
		expect(refusalOf(() => open('labels', holding(['asset.read', TENANT_LEVEL]), NOW, base))).toMatchObject({ permission: 'asset.read and image.read' });
		expect(open('labels', holding(['asset.read', TENANT_LEVEL], ['image.read', TENANT_LEVEL]), NOW, base).id).toBe('labels');
	});
});
