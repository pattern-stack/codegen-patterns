/**
 * `databaseIssues` (SYNC-1): what a database is missing for the feeds. Each test takes one thing away from a database
 * that has everything and names the one problem it must cause. The catalog queries that produce these facts run against
 * a real Postgres in `test/integration/project-sync.integration.test.ts`.
 */

import { describe, expect, it } from 'bun:test';

import { databaseIssues, SYNC_RULES, syncIssueLine, type DatabaseTableFacts, type ElectricDatabaseFacts, type ProjectSync } from '../../../derived/sync';

const feed = (over: Partial<ProjectSync['feeds'][number]>): ProjectSync['feeds'][number] => ({
	id: 'tasks',
	entity: 'task',
	table: 'tasks',
	load: 'whole',
	primaryKey: ['id'],
	columns: ['id', 'organization_id', 'project_id'],
	tenantColumn: 'organization_id',
	readsTables: ['tasks'],
	readPermissions: ['task.read'],
	...over,
});

/** `comments` follows `tasks`, which has no feed of its own. */
const SYNC: ProjectSync = {
	projectMode: 'api',
	feeds: [feed({ id: 'comments', entity: 'comment', table: 'comments', load: 'on_demand', readsTables: ['comments', 'tasks'] })],
	tables: ['comments', 'tasks'],
	issues: [],
};

const ready = (table: string, over: Partial<DatabaseTableFacts> = {}): DatabaseTableFacts => ({
	table,
	exists: true,
	fullReplicaIdentity: true,
	granted: true,
	published: true,
	indexedFirst: ['id', 'organization_id', 'task_id'],
	foreignKeys: ['task_id'],
	...over,
});
const database = (comments: Partial<DatabaseTableFacts> = {}, tasks: Partial<DatabaseTableFacts> = {}, otherPublished: string[] = []): ElectricDatabaseFacts => ({
	name: 'app',
	role: { canLogin: true, canConnect: true, canReplicate: true },
	tables: [ready('comments', comments), ready('tasks', tasks)],
	otherPublished,
	otherReadable: [],
});
const found = (db: ElectricDatabaseFacts, sync = SYNC) => databaseIssues(sync, db).map((i) => [i.rule, i.severity, i.name]);

describe('databaseIssues', () => {
	it('a database with everything has none', () => {
		expect(found(database())).toEqual([]);
	});

	it('a table a rule reads that is not published, has no full replica identity or no grant is an error, with or without a feed', () => {
		expect(found(database({ published: false }))).toEqual([['not_published', 'error', 'comments']]);
		expect(found(database({}, { published: false }))).toEqual([['not_published', 'error', 'tasks']]);
		expect(found(database({}, { fullReplicaIdentity: false }))).toEqual([['replica_identity', 'error', 'tasks']]);
		expect(found(database({}, { granted: false }))).toEqual([['not_granted', 'error', 'tasks']]);
	});

	it('names the feeds that stop for a table with none of its own', () => {
		const [issue] = databaseIssues(SYNC, database({}, { published: false }));
		expect(syncIssueLine(issue!)).toBe(
			'table tasks: it is not in the publication electric_publication_default, so a change to it never reaches the feeds that read it (comments). Apply electric.sql.',
		);
	});

	it('a table that is not there is that one error, not five', () => {
		const gone = { exists: false, published: false, granted: false, fullReplicaIdentity: false, indexedFirst: [], foreignKeys: [] };
		expect(found(database(gone))).toEqual([['table_missing', 'error', 'comments']]);
	});

	it('a feed whose table has no index that starts with its tenant column is an error; a table that is only read is not asked', () => {
		expect(found(database({ indexedFirst: ['id', 'task_id'] }))).toEqual([['tenant_index', 'error', 'comments']]);
		expect(found(database({}, { indexedFirst: ['id'] }))).toEqual([]);
		const shared = { ...SYNC, feeds: [feed({ ...SYNC.feeds[0], tenantColumn: null })] };
		expect(found(database({ indexedFirst: ['id', 'task_id'] }), shared)).toEqual([]);
	});

	it('an on-demand feed with a foreign key no index starts with is a warning; a whole one is not asked', () => {
		expect(found(database({ indexedFirst: ['id', 'organization_id'] }))).toEqual([['foreign_key_index', 'warning', 'comments']]);
		const whole = { ...SYNC, feeds: [feed({ ...SYNC.feeds[0], load: 'whole' })] };
		expect(found(database({ indexedFirst: ['id', 'organization_id'] }), whole)).toEqual([]);
	});

	it('a published table no feed reads is a warning', () => {
		expect(found(database({}, {}, ['old_notes']))).toEqual([['published_unread', 'warning', 'old_notes']]);
	});

	it('a table the database was not asked about is a bug, never a table with nothing wrong', () => {
		expect(() => databaseIssues(SYNC, { ...database(), tables: [ready('comments')] })).toThrow("the database was not asked about 'tasks'");
	});

	it('a role that cannot log in, connect or replicate is an error each; one that is missing is that one error, grants included', () => {
		expect(found({ ...database(), role: { canLogin: false, canConnect: true, canReplicate: true } })).toEqual([['role_login', 'error', 'electric_user']]);
		expect(found({ ...database(), role: { canLogin: true, canConnect: false, canReplicate: true } })).toEqual([['role_connect', 'error', 'electric_user']]);
		expect(found({ ...database(), role: { canLogin: true, canConnect: true, canReplicate: false } })).toEqual([['role_replication', 'error', 'electric_user']]);
		expect(found({ ...database({ granted: false }, { granted: false }), role: null })).toEqual([['role_missing', 'error', 'electric_user']]);
	});

	it('a table the role may read and no feed does is an error: one per thing that lets it, with every table and what ends it', () => {
		const otherReadable: ElectricDatabaseFacts['otherReadable'] = [
			{ table: 'audits', by: 'grant', through: null },
			{ table: 'keys', by: 'member', through: 'readers' },
			{ table: 'logs', by: 'grant', through: null },
			{ table: 'plans', by: 'member', through: '"Staff"' },
			{ table: 'secrets', by: 'public', through: null },
		];
		const issues = databaseIssues(SYNC, { ...database(), otherReadable });
		expect(issues.map((i) => [i.rule, i.severity, i.name])).toEqual(Array(4).fill(['role_reads_more', 'error', 'electric_user']));
		expect(issues.map((i) => /Run (.+)\.$/.exec(i.message)?.[1])).toEqual([
			'REVOKE SELECT ON audits, logs FROM electric_user',
			'REVOKE readers FROM electric_user',
			'REVOKE "Staff" FROM electric_user',
			'REVOKE SELECT ON secrets FROM PUBLIC',
		]);
		// Also when nothing syncs any more: what was granted for a feed is still granted.
		expect(found({ ...database(), tables: [], otherPublished: [], otherReadable }, { ...SYNC, feeds: [], tables: [] })).toHaveLength(4);
	});

	it('with no feed there is nothing for a role to do, so none is asked for', () => {
		expect(found({ ...database(), role: null, tables: [], otherPublished: [], otherReadable: [] }, { ...SYNC, feeds: [], tables: [] })).toEqual([]);
	});

	it('the rules that only warn', () => {
		expect(Object.entries(SYNC_RULES).filter(([, r]) => r.severity === 'warning').map(([k]) => k)).toEqual([
			'junction_rows',
			'on_demand_in_browser',
			'published_unread',
			'foreign_key_index',
		]);
	});
});
