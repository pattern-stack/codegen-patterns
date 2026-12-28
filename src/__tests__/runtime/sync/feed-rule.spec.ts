/**
 * `feed-rule.ts`: an entity's scope printed as Electric's `where` (SYNC-0), and the rows it follows (SYNC-4).
 *
 * These hold the text and the refusals. That Electric takes the text, and that a feed opened with it holds the rows the
 * repository returns, is `just test-electric`: a test that never asks Electric can't show either.
 */
import { describe, expect, it } from 'bun:test';
import { PgDialect, pgSchema, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { scopeFilter, tableScope, UNSCOPED, type ScopeConfig } from '../../../../runtime/base-classes/scope-filters';
import { MissingTenantIdError, withRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { FeedRefusedError, feedRule, type FeedRefusal } from '../../../../runtime/sync/feed-rule';
import { households, HOUSEHOLDS_SCOPE, notices, rooms } from '../base-classes/_household';

const TENANT = '11111111-1111-4111-8111-111111111111';
const MEMBER: RequesterContext = { userId: 'user-1', tenantId: TENANT };

const projects = pgTable('projects', {
	id: uuid('id').primaryKey(),
	workspaceId: uuid('workspace_id').notNull(),
	programId: uuid('program_id').notNull(),
	userId: uuid('user_id'),
	deletedAt: timestamp('deleted_at'),
});
const programs = pgSchema('crm').table('programs', { id: uuid('id').primaryKey(), deletedAt: timestamp('deleted_at') });
const tasks = pgTable('app_tasks', {
	id: uuid('id').primaryKey(),
	workspaceId: uuid('workspace_id').notNull(),
	userId: uuid('user_id'),
	projectId: uuid('project_id').notNull(),
	parentId: uuid('parent_id'),
	deletedAt: timestamp('deleted_at'),
});
const people = pgTable('people', { id: uuid('id').primaryKey(), workspaceId: uuid('workspace_id').notNull() });
const projectPeople = pgTable(
	'project_people',
	{ projectId: uuid('project_id').notNull(), personId: uuid('person_id').notNull() },
	(t) => [primaryKey({ columns: [t.projectId, t.personId] })],
);

const scope = (over: Partial<ScopeConfig> = {}) => tableScope(tasks, { ...UNSCOPED, ...over } as ScopeConfig);
const TENANT_SCOPED = { tenantScoped: true, tenantColumn: 'workspaceId' } as const;
const PROJECT_SCOPE: ScopeConfig = { ...UNSCOPED, softDelete: true };
/** A project that is itself a part, of a program. */
const PROJECT_OF_PROGRAM: ScopeConfig = { ...PROJECT_SCOPE, ownerScope: { table: programs, key: 'programId', scope: PROJECT_SCOPE } };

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
		const odd = pgSchema('Crm').table('My "Tasks"', { id: uuid('id').primaryKey(), tenant: text('Tenant "Id"').notNull() });
		const s = tableScope(odd, { ...UNSCOPED, tenantScoped: true, tenantColumn: 'tenant' });
		expect(feedRule(s, MEMBER, 'Tasks')).toEqual({
			table: '"Crm"."My ""Tasks"""',
			where: '"Tenant ""Id""" = $1',
			params: { '1': TENANT },
		});
	});

	it('the same tests, in the same order, as the repository prints from the same scope', async () => {
		const dialect = new PgDialect();
		const followed: Partial<ScopeConfig>[] = [
			{},
			{ baseScope: { table: projects, scope: PROJECT_SCOPE } },
			{ ownerScope: { table: projects, key: 'projectId', scope: PROJECT_OF_PROGRAM } },
			{ ends: [{ table: projects, key: 'projectId', scope: { ...PROJECT_SCOPE, ...TENANT_SCOPED } }, { table: people, key: 'id', scope: { ...UNSCOPED, ...TENANT_SCOPED } }] },
		];
		for (const follows of followed) {
			for (const softDelete of [true, false]) {
				for (const tenant of [TENANT_SCOPED, {}]) {
					const s = scope({ softDelete, ...tenant, ...follows });
					const rule = feedRule(s, MEMBER, 'Tasks');
					const repository = await withRequester(MEMBER, () => {
						const filter = scopeFilter(tasks, s, 'Tasks');
						return filter === undefined ? null : dialect.sqlToQuery(filter);
					});
					// One is `exists (select 1 from "t" where "t"."id" = "tasks"."key" and …)` and the other `"key" in (select "id" from
					// "t" where …)`, Drizzle qualifies each column, parenthesizes each test and numbers a value each time it is used.
					const plain = repository?.sql
						.replace(/exists \(select 1 from (\S+) where \(+\S+"id" = \S+\.("\w+")\)* and /g, '$2 in select "id" from $1 where ')
						.replace(/("\w+"\.)+(?="\w+"( =| is| in))/g, '')
						.replace(/[()]/g, '')
						.replace(/\$\d+/g, '$1') ?? null;
					expect(plain).toBe(rule.where?.toLowerCase().replace(/[()]/g, '') ?? null);
					expect([...new Set(repository?.params ?? [])]).toEqual(Object.values(rule.params));
				}
			}
		}
	});
});

describe('feedRule: a row that follows another', () => {
	it('a part, by its key, under its owner’s rule', () => {
		const part = scope({ ...TENANT_SCOPED, ownerScope: { table: projects, key: 'projectId', scope: PROJECT_SCOPE } });
		expect(feedRule(part, MEMBER, 'Tasks')).toEqual({
			table: '"app_tasks"',
			where: '"workspace_id" = $1 AND "project_id" IN (SELECT "id" FROM "projects" WHERE "deleted_at" IS NULL)',
			params: { '1': TENANT },
		});
	});

	it('a part of a part, one subquery inside the other, on the followed table’s own name and schema', () => {
		const part = scope({ ownerScope: { table: projects, key: 'projectId', scope: PROJECT_OF_PROGRAM } });
		expect(feedRule(part, MEMBER, 'Tasks').where).toBe(
			'"project_id" IN (SELECT "id" FROM "projects" WHERE "deleted_at" IS NULL AND ' +
				'"program_id" IN (SELECT "id" FROM "crm"."programs" WHERE "deleted_at" IS NULL))',
		);
	});

	it('a family child, by its own id, under its base’s rule, and through it the base’s owner', () => {
		const child = (base: ScopeConfig) => scope({ ...TENANT_SCOPED, baseScope: { table: projects, scope: base } });
		expect(feedRule(child(PROJECT_SCOPE), MEMBER, 'Tasks').where).toBe(
			'"workspace_id" = $1 AND "id" IN (SELECT "id" FROM "projects" WHERE "deleted_at" IS NULL)',
		);
		expect(feedRule(child(PROJECT_OF_PROGRAM), MEMBER, 'Tasks').where).toBe(
			'"workspace_id" = $1 AND "id" IN (SELECT "id" FROM "projects" WHERE "deleted_at" IS NULL AND ' +
				'"program_id" IN (SELECT "id" FROM "crm"."programs" WHERE "deleted_at" IS NULL))',
		);
	});

	it('a link, under the whole rule of each end: its tenant too, as one parameter', () => {
		const link = tableScope(projectPeople, {
			...UNSCOPED,
			ends: [
				{ table: projects, key: 'projectId', scope: tableScope(projects, { ...PROJECT_SCOPE, ...TENANT_SCOPED }) },
				{ table: people, key: 'personId', scope: tableScope(people, { ...UNSCOPED, ...TENANT_SCOPED }) },
			],
		});
		expect(feedRule(link, MEMBER, 'Links')).toEqual({
			table: '"project_people"',
			where:
				'"project_id" IN (SELECT "id" FROM "projects" WHERE "deleted_at" IS NULL AND "workspace_id" = $1) AND ' +
				'"person_id" IN (SELECT "id" FROM "people" WHERE "workspace_id" = $1)',
			params: { '1': TENANT },
		});
	});

	it('a family base, unless its child’s owner is out of sight: the one NOT IN, so that a base row with no child stays (FAM-2)', () => {
		const child = (owner: ScopeConfig) => ({ table: tasks, ownerScope: { table: projects, key: 'projectId', scope: owner } });
		const base = (...children: ReturnType<typeof child>[]) => feedRule(tableScope(people, { ...UNSCOPED, ...TENANT_SCOPED, children }), MEMBER, 'Tasks').where;
		const hidden = '"id" NOT IN (SELECT "id" FROM "app_tasks" WHERE NOT ("project_id" IN (SELECT "id" FROM "projects" WHERE "deleted_at" IS NULL)))';
		expect(base(child(PROJECT_SCOPE))).toBe(`"workspace_id" = $1 AND ${hidden}`);
		expect(base(child(PROJECT_SCOPE), child(PROJECT_SCOPE))).toBe(`"workspace_id" = $1 AND ${hidden} AND ${hidden}`);
		expect(base(child(UNSCOPED))).toBe('"workspace_id" = $1');
		// A child whose key can be null: without the IS NOT NULL, one that names no owner would not be hidden, and its base row would stay.
		const optional = { table: tasks, ownerScope: { table: projects, key: 'parentId', scope: PROJECT_SCOPE } };
		expect(base(optional)).toBe(
			'"workspace_id" = $1 AND "id" NOT IN (SELECT "id" FROM "app_tasks" WHERE NOT ("parent_id" IS NOT NULL AND "parent_id" IN (SELECT "id" FROM "projects" WHERE "deleted_at" IS NULL)))',
		);
		expect(refusal(() => base(child({ ...PROJECT_SCOPE, userTracking: true })))).toBe('user_tracking');
	});

	it('nothing, for a followed row whose scope asks nothing', () => {
		const s = scope({ softDelete: true, ownerScope: { table: projects, key: 'projectId', scope: UNSCOPED } });
		expect(feedRule(s, MEMBER, 'Tasks').where).toBe('"deleted_at" IS NULL');
	});

	it('asks IS NOT NULL beside every comparison of a column that can be null: a key, a tenant, what a subquery selects', () => {
		const optional = pgTable('optional', { id: uuid('id'), workspaceId: uuid('workspace_id') });
		const whole: ScopeConfig = { ...UNSCOPED, ...TENANT_SCOPED };
		const s = tableScope(tasks, { ...UNSCOPED, ends: [{ table: optional, key: 'parentId', scope: whole }] });
		expect(feedRule(s, MEMBER, 'Tasks').where).toBe(
			'"parent_id" IS NOT NULL AND "parent_id" IN (SELECT "id" FROM "optional" WHERE ' +
				'"id" IS NOT NULL AND "workspace_id" IS NOT NULL AND "workspace_id" = $1)',
		);
		expect(feedRule(tableScope(optional, whole), MEMBER, 'Optional').where).toBe('"workspace_id" IS NOT NULL AND "workspace_id" = $1');
	});
});

describe("feedRule: the tenant's own table, and its parts (TEN-2)", () => {
	const HOUSEHOLD = '"tenant_own_table"."households" WHERE "deleted_at" IS NULL AND "id" = $1';
	const ownerScope = { table: households, key: 'householdId', scope: HOUSEHOLDS_SCOPE };
	const FEEDS = [
		['the household: the one row that is the caller’s tenant', HOUSEHOLDS_SCOPE, '"deleted_at" IS NULL AND "id" = $1'],
		[
			'a part with a tenant column: by that column, and by its household',
			tableScope(rooms, { ...UNSCOPED, tenantScoped: true, tenantColumn: 'householdId', ownerScope }),
			`"household_id" = $1 AND "household_id" IN (SELECT "id" FROM ${HOUSEHOLD})`,
		],
		['a part without one: by its household, whose `id` is the tenant', tableScope(notices, { ...UNSCOPED, ownerScope }), `"household_id" IN (SELECT "id" FROM ${HOUSEHOLD})`],
	] as const;

	it.each(FEEDS)('%s', (_which, s, where) => {
		expect(feedRule(s, MEMBER, 'Tasks')).toMatchObject({ where, params: { '1': TENANT } });
	});

	it.each(FEEDS)('%s; no feed for a caller in no one tenant', (_which, s) => {
		expect(() => feedRule(s, { userId: 'user-1' }, 'Tasks')).toThrow(MissingTenantIdError);
		expect(refusal(() => feedRule(s, { userId: 'user-1', tenantId: null }, 'Tasks'))).toBe('system_partition');
		expect(refusal(() => feedRule(s, { ...MEMBER, tenantScope: 'all' }, 'Tasks'))).toBe('every_tenant');
	});
});

describe('feedRule: a person, seen through a membership (PEOPLE-1)', () => {
	const members = pgTable('memberships', {
		workspaceId: uuid('workspace_id').notNull(),
		userId: uuid('user_id').notNull(),
		deletedAt: timestamp('deleted_at'),
	});
	const membership: ScopeConfig = { ...UNSCOPED, ...TENANT_SCOPED, softDelete: true };
	const person: ScopeConfig = { ...UNSCOPED, seenThrough: { table: members, key: 'userId', scope: membership } };
	const IN_SIGHT = '"id" IN (SELECT "user_id" FROM "memberships" WHERE "deleted_at" IS NULL AND "workspace_id" = $1)';

	it('the members of the caller’s workspace, one rule for all of them: a caller who is none isn’t in it', () => {
		for (const userId of ['user-1', 'user-2']) {
			expect(feedRule(tableScope(people, person), { userId, tenantId: TENANT }, 'Tasks')).toEqual({
				table: '"people"',
				where: IN_SIGHT,
				params: { '1': TENANT },
			});
		}
	});

	it('what follows a person, by its key', () => {
		const part = scope({ ownerScope: { table: people, key: 'projectId', scope: person } });
		expect(feedRule(part, MEMBER, 'Tasks').where).toBe(`"project_id" IN (SELECT "id" FROM "people" WHERE ${IN_SIGHT})`);
	});

	it('refuses who names no one workspace, who names nobody, and a membership that doesn’t say whose it is', () => {
		const s = tableScope(people, person);
		expect(() => feedRule(s, { userId: 'user-1' }, 'Tasks')).toThrow(MissingTenantIdError);
		expect(refusal(() => feedRule(s, { userId: 'user-1', tenantId: null }, 'Tasks'))).toBe('system_partition');
		expect(refusal(() => feedRule(s, { ...MEMBER, tenantScope: 'all' }, 'Tasks'))).toBe('every_tenant');
		expect(refusal(() => feedRule(s, { tenantId: TENANT }, 'Tasks'))).toBe('names_nobody');
		const open = { ...person, seenThrough: { table: members, key: 'userId', scope: { ...UNSCOPED, softDelete: true } } } as ScopeConfig;
		expect(refusal(() => feedRule(tableScope(people, open), MEMBER, 'Tasks'))).toBe('incomplete_scope');
	});
});

describe('feedRule: what it refuses', () => {
	it('a tenant-scoped table and a caller with no tenant', () => {
		expect(() => feedRule(scope(TENANT_SCOPED), { userId: 'user-1' }, 'Tasks')).toThrow(MissingTenantIdError);
	});

	it('a tenant-scoped table and a caller in the system partition, or across tenants', () => {
		expect(refusal(() => feedRule(scope(TENANT_SCOPED), { tenantId: null }, 'Tasks'))).toBe('system_partition');
		expect(refusal(() => feedRule(scope(TENANT_SCOPED), { tenantId: TENANT, tenantScope: 'all' }, 'Tasks'))).toBe('every_tenant');
	});

	it('gives the first reason, in one order: an unknown test, the user, the tenant, a followed row', () => {
		const ownerScope = { table: projects, key: 'projectId', scope: { ...PROJECT_SCOPE, userTracking: true } };
		const nobody = { tenantId: null, tenantScope: 'all' } as const;
		const all = { ...TENANT_SCOPED, userTracking: true, ownerScope };
		const unknown = { ...all, archived: true } as unknown as Partial<ScopeConfig>;
		expect(refusal(() => feedRule(scope(unknown), nobody, 'Tasks'))).toBe('incomplete_scope');
		expect(refusal(() => feedRule(scope(all), nobody, 'Tasks'))).toBe('user_tracking');
		const notTracked = scope({ ...all, userTracking: false });
		expect(refusal(() => feedRule(notTracked, nobody, 'Tasks'))).toBe('every_tenant');
		expect(refusal(() => feedRule(notTracked, { tenantId: null }, 'Tasks'))).toBe('system_partition');
		expect(() => feedRule(notTracked, {}, 'Tasks')).toThrow(MissingTenantIdError);
		expect(refusal(() => feedRule(notTracked, MEMBER, 'Tasks'))).toBe('user_tracking');
	});

	it('a link with a tenant-scoped end, and a caller in no one tenant: the link has no tenant of its own to ask', () => {
		const link = tableScope(projectPeople, { ...UNSCOPED, ends: [{ table: people, key: 'personId', scope: { ...UNSCOPED, ...TENANT_SCOPED } }] });
		expect(refusal(() => feedRule(link, { tenantId: null }, 'Tasks'))).toBe('system_partition');
		expect(refusal(() => feedRule(link, { tenantId: TENANT, tenantScope: 'all' }, 'Tasks'))).toBe('every_tenant');
		expect(() => feedRule(link, { userId: 'user-1' }, 'Tasks')).toThrow(MissingTenantIdError);
	});

	it('a user-tracked table, for every caller', () => {
		const s = scope({ ...TENANT_SCOPED, userTracking: true });
		for (const requester of [MEMBER, { ...MEMBER, scope: 'org', orgUserIds: ['user-1'] }, { ...MEMBER, scope: 'superuser' }] as const) {
			expect(refusal(() => feedRule(s, requester, 'Tasks'))).toBe('user_tracking');
		}
	});

	it('a followed row that is user-tracked, at any depth, as user-tracked', () => {
		const tracked: ScopeConfig = { ...UNSCOPED, userTracking: true };
		const owner = { table: projects, key: 'projectId', scope: tracked };
		expect(refusal(() => feedRule(scope({ ownerScope: owner }), MEMBER, 'Tasks'))).toBe('user_tracking');
		const chain = scope({ baseScope: { table: tasks, scope: { ...UNSCOPED, ownerScope: owner } } });
		expect(refusal(() => feedRule(chain, MEMBER, 'Tasks'))).toBe('user_tracking');
		expect(refusal(() => feedRule(scope({ ends: [owner] }), MEMBER, 'Tasks'))).toBe('user_tracking');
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
		for (const follows of [{ ownerScope: owner }, { baseScope: owner }, { ends: [owner] }]) {
			expect(refusal(() => feedRule(scope(follows), MEMBER, 'Tasks'))).toBe('incomplete_scope');
		}
	});

	it('a scope naming a column the table does not have', () => {
		const s = tableScope(projects, { ...UNSCOPED, tenantScoped: true, tenantColumn: 'tenantId' });
		expect(() => feedRule(s, MEMBER, 'Projects')).toThrow("Projects: table has no column 'tenantId'");
		const link = scope({ ends: [{ table: projects, key: 'projectKey', scope: PROJECT_SCOPE }] });
		expect(() => feedRule(link, MEMBER, 'Tasks')).toThrow("Tasks: table has no column 'projectKey'");
	});
});
