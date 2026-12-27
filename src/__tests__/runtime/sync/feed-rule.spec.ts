/**
 * `feed-rule.ts`: an entity's scope printed as Electric's `where` (SYNC-0).
 *
 * These hold the text and the refusals. That Electric takes the text, and that a feed opened with it holds the rows the
 * repository returns, is `just test-electric`: a test that never asks Electric can't show either.
 */
import { describe, expect, it } from 'bun:test';
import { PgDialect, pgSchema, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { scopeFilter, tableScope, UNSCOPED, type ScopeConfig } from '../../../../runtime/base-classes/scope-filters';
import { MissingTenantIdError, withRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { FeedRefusedError, feedRule, type FeedRefusal } from '../../../../runtime/sync/feed-rule';

const TENANT = '11111111-1111-4111-8111-111111111111';
const MEMBER: RequesterContext = { userId: 'user-1', tenantId: TENANT };

const projects = pgTable('projects', {
	id: uuid('id').primaryKey(),
	userId: uuid('user_id'),
	deletedAt: timestamp('deleted_at'),
});
const tasks = pgTable('app_tasks', {
	id: uuid('id').primaryKey(),
	workspaceId: uuid('workspace_id'),
	userId: uuid('user_id'),
	projectId: uuid('project_id'),
	deletedAt: timestamp('deleted_at'),
});

const scope = (over: Partial<ScopeConfig> = {}) => tableScope(tasks, { ...UNSCOPED, ...over } as ScopeConfig);
const TENANT_SCOPED = { tenantScoped: true, tenantColumn: 'workspaceId', enforcement: 'strict' } as const;
const PROJECT_SCOPE: ScopeConfig = { ...UNSCOPED, softDelete: true };

function refusal(print: () => unknown): FeedRefusal {
	try {
		print();
	} catch (error) {
		expect(error).toBeInstanceOf(FeedRefusedError);
		expect((error as Error).message).toStartWith('Tasks: no feed: ');
		return (error as FeedRefusedError).refusal;
	}
	throw new Error('printed a rule');
}

describe('feedRule: what it prints', () => {
	it('the tenant and soft delete, by the columns own SQL names, on the SQL table', () => {
		expect(feedRule(scope({ softDelete: true, ...TENANT_SCOPED }), MEMBER, 'Tasks')).toEqual({
			table: '"app_tasks"',
			where: '"deleted_at" IS NULL AND "workspace_id" = $1',
			params: { '1': TENANT },
		});
	});

	it('one test alone, and only the parameters it uses', () => {
		expect(feedRule(scope({ softDelete: true }), MEMBER, 'Tasks')).toEqual({
			table: '"app_tasks"',
			where: '"deleted_at" IS NULL',
			params: {},
		});
		expect(feedRule(scope(TENANT_SCOPED), MEMBER, 'Tasks')).toEqual({
			table: '"app_tasks"',
			where: '"workspace_id" = $1',
			params: { '1': TENANT },
		});
	});

	it('no test at all is null, whatever tenant the caller acts in', () => {
		for (const requester of [MEMBER, {}, { tenantId: null }, { tenantId: TENANT, tenantScope: 'all' }] as const) {
			expect(feedRule(scope(), requester, 'Tasks')).toEqual({ table: '"app_tasks"', where: null, params: {} });
			// Nor does it matter to a table that has a test of its own, and no tenants.
			expect(feedRule(scope({ softDelete: true }), requester, 'Tasks').where).toBe('"deleted_at" IS NULL');
		}
	});

	it('two members of one tenant have one rule', () => {
		const s = scope({ softDelete: true, ...TENANT_SCOPED });
		expect(feedRule(s, { userId: 'user-2', tenantId: TENANT }, 'Tasks')).toEqual(feedRule(s, MEMBER, 'Tasks'));
	});

	it('quotes names: a schema, capitals, and a quote inside one', () => {
		const odd = pgSchema('Crm').table('My "Tasks"', { id: uuid('id').primaryKey(), tenant: text('Tenant "Id"') });
		const s = tableScope(odd, { ...UNSCOPED, tenantScoped: true, tenantColumn: 'tenant' });
		expect(feedRule(s, MEMBER, 'Tasks')).toEqual({
			table: '"Crm"."My ""Tasks"""',
			where: '"Tenant ""Id""" = $1',
			params: { '1': TENANT },
		});
	});

	it('the same tests, in the same order, as the repository prints from the same scope', async () => {
		const dialect = new PgDialect();
		for (const softDelete of [true, false]) {
			for (const tenant of [TENANT_SCOPED, {}]) {
				const s = scope({ softDelete, ...tenant });
				const rule = feedRule(s, MEMBER, 'Tasks');
				const repository = await withRequester(MEMBER, () => {
					const filter = scopeFilter(tasks, s, 'Tasks');
					return filter === undefined ? null : dialect.sqlToQuery(filter);
				});
				// Drizzle qualifies each column with its table, parenthesizes each test, and writes lower case.
				const plain = repository?.sql.replaceAll('"app_tasks".', '').replace(/[()]/g, '') ?? null;
				expect(plain).toBe(rule.where?.replaceAll('IS NULL', 'is null').replaceAll(' AND ', ' and ') ?? null);
				expect(repository?.params ?? []).toEqual(Object.values(rule.params));
			}
		}
	});
});

describe('feedRule: what it refuses', () => {
	it('a tenant-scoped table and a caller with no tenant, whatever the enforcement', () => {
		for (const enforcement of ['strict', 'lenient'] as const) {
			const s = scope({ ...TENANT_SCOPED, enforcement });
			expect(() => feedRule(s, { userId: 'user-1' }, 'Tasks')).toThrow(MissingTenantIdError);
		}
	});

	it('a tenant-scoped table and a caller in the system partition, or across tenants', () => {
		expect(refusal(() => feedRule(scope(TENANT_SCOPED), { tenantId: null }, 'Tasks'))).toBe('system_partition');
		expect(refusal(() => feedRule(scope(TENANT_SCOPED), { tenantId: TENANT, tenantScope: 'all' }, 'Tasks'))).toBe('every_tenant');
	});

	it('gives the first reason, in one order: an unknown test, the user, the tenant, a followed row', () => {
		const ownerScope = { table: projects, key: 'projectId', scope: PROJECT_SCOPE };
		const nobody = { tenantId: null, tenantScope: 'all' } as const;
		const all = { ...TENANT_SCOPED, userTracking: true, ownerScope };
		const unknown = { ...all, archived: true } as unknown as Partial<ScopeConfig>;
		expect(refusal(() => feedRule(scope(unknown), nobody, 'Tasks'))).toBe('incomplete_scope');
		expect(refusal(() => feedRule(scope(all), nobody, 'Tasks'))).toBe('user_tracking');
		const notTracked = scope({ ...all, userTracking: false });
		expect(refusal(() => feedRule(notTracked, nobody, 'Tasks'))).toBe('every_tenant');
		expect(refusal(() => feedRule(notTracked, { tenantId: null }, 'Tasks'))).toBe('system_partition');
		expect(() => feedRule(notTracked, {}, 'Tasks')).toThrow(MissingTenantIdError);
		expect(refusal(() => feedRule(notTracked, MEMBER, 'Tasks'))).toBe('followed_row');
	});

	it('a user-tracked table, for every caller', () => {
		const s = scope({ ...TENANT_SCOPED, userTracking: true });
		for (const requester of [MEMBER, { ...MEMBER, scope: 'org', orgUserIds: ['user-1'] }, { ...MEMBER, scope: 'superuser' }] as const) {
			expect(refusal(() => feedRule(s, requester, 'Tasks'))).toBe('user_tracking');
		}
	});

	it('a table that follows its base or its owner', () => {
		expect(refusal(() => feedRule(scope({ baseScope: { table: projects, scope: PROJECT_SCOPE } }), MEMBER, 'Tasks'))).toBe('followed_row');
		const part = scope({ ...TENANT_SCOPED, ownerScope: { table: projects, key: 'projectId', scope: PROJECT_SCOPE } });
		expect(refusal(() => feedRule(part, MEMBER, 'Tasks'))).toBe('followed_row');
	});

	it('a link that follows its ends, and one with an end that is user-tracked', () => {
		const end = { table: projects, key: 'projectId', scope: PROJECT_SCOPE };
		expect(refusal(() => feedRule(scope({ ends: [end] }), MEMBER, 'Tasks'))).toBe('followed_row');
		const tracked = { ...end, scope: { ...PROJECT_SCOPE, userTracking: true } };
		expect(refusal(() => feedRule(scope({ ends: [tracked, end] }), MEMBER, 'Tasks'))).toBe('user_tracking');
	});

	it('a followed row that is user-tracked, at any depth, as user-tracked', () => {
		const tracked: ScopeConfig = { ...UNSCOPED, userTracking: true };
		const owner = { table: projects, key: 'projectId', scope: tracked };
		expect(refusal(() => feedRule(scope({ ownerScope: owner }), MEMBER, 'Tasks'))).toBe('user_tracking');
		const chain = scope({ baseScope: { table: tasks, scope: { ...UNSCOPED, ownerScope: owner } } });
		expect(refusal(() => feedRule(chain, MEMBER, 'Tasks'))).toBe('user_tracking');
	});

	it('a scope that leaves a test unsaid, or holds one it does not know: never a wider rule', () => {
		const whole = { softDelete: true, userTracking: false, ...TENANT_SCOPED };
		for (const key of ['softDelete', 'userTracking', 'tenantScoped', 'tenantColumn'] as const) {
			const { [key]: _left, ...rest } = whole;
			const s = { ...rest, table: tasks } as unknown as ReturnType<typeof scope>;
			expect(refusal(() => feedRule(s, MEMBER, 'Tasks'))).toBe('incomplete_scope');
		}
		const newer = { ...whole, table: tasks, archived: true } as unknown as ReturnType<typeof scope>;
		expect(refusal(() => feedRule(newer, MEMBER, 'Tasks'))).toBe('incomplete_scope');
		// The same, on a row this one follows.
		const owner = { table: projects, key: 'projectId', scope: { ...PROJECT_SCOPE, archived: true } as unknown as ScopeConfig };
		expect(refusal(() => feedRule(scope({ ownerScope: owner }), MEMBER, 'Tasks'))).toBe('incomplete_scope');
	});

	it('a scope naming a column the table does not have', () => {
		const s = tableScope(projects, { ...UNSCOPED, tenantScoped: true, tenantColumn: 'tenantId' });
		expect(() => feedRule(s, MEMBER, 'Projects')).toThrow("Projects: table has no column 'tenantId'");
	});
});
