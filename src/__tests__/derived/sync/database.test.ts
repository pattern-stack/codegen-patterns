/**
 * `databaseIssues` (SYNC-1): what a database is missing for the feeds. Each test takes one thing away from a database
 * that has everything and names the one problem it must cause. The catalog queries that produce these facts run against
 * a real Postgres in `test/integration/project-sync.integration.test.ts`.
 */

import { describe, expect, it } from 'bun:test';
import { parse } from 'yaml';

import { EntityDefinitionSchema } from '../../../schema/entity-definition.schema';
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
	unreadTables: ['notes', 'old_notes'],
	issues: [],
};

const ready = (table: string, over: Partial<DatabaseTableFacts> = {}): DatabaseTableFacts => ({
	table,
	exists: true,
	fullReplicaIdentity: true,
	granted: true,
	published: true,
	indexes: [['id'], ['organization_id'], ['task_id']],
	foreignKeys: ['task_id'],
	partialIndexes: [],
	...over,
});
const database = (comments: Partial<DatabaseTableFacts> = {}, tasks: Partial<DatabaseTableFacts> = {}, otherPublished: ElectricDatabaseFacts['otherPublished'] = []): ElectricDatabaseFacts => ({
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
		const gone = { exists: false, published: false, granted: false, fullReplicaIdentity: false, indexes: [], partialIndexes: [], foreignKeys: [] };
		expect(found(database(gone))).toEqual([['table_missing', 'error', 'comments']]);
	});

	it('a feed whose table has no index that starts with its tenant column is an error; a table that is only read is not asked', () => {
		expect(found(database({ indexes: [['id'], ['task_id']] }))).toEqual([['tenant_index', 'error', 'comments']]);
		expect(found(database({ indexes: [['id'], ['task_id', 'organization_id']] }))).toEqual([['tenant_index', 'error', 'comments']]);
		expect(found(database({}, { indexes: [['id']] }))).toEqual([]);
		const shared = { ...SYNC, feeds: [feed({ ...SYNC.feeds[0], tenantColumn: null })] };
		expect(found(database({ indexes: [['id'], ['task_id']] }), shared)).toEqual([]);
	});

	it('an on-demand feed with a foreign key no index starts with is a warning; a whole one is not asked', () => {
		const bare = { indexes: [['id'], ['organization_id']] };
		expect(found(database(bare))).toEqual([['foreign_key_index', 'warning', 'comments']]);
		const whole = { ...SYNC, feeds: [feed({ ...SYNC.feeds[0], load: 'whole' })] };
		expect(found(database(bare), whole)).toEqual([]);
	});

	it("an index on the tenant and then the key serves the feed, which filters on both; one with anything else in front doesn't", () => {
		expect(found(database({ indexes: [['organization_id', 'task_id']] }))).toEqual([]);
		expect(found(database({ indexes: [['organization_id', 'task_id', 'created_at']] }))).toEqual([]);
		const warned = [['foreign_key_index', 'warning', 'comments']];
		expect(found(database({ indexes: [['organization_id', 'created_at', 'task_id']] }))).toEqual(warned);
		expect(found(database({ indexes: [['organization_id'], [null, 'task_id'], ['created_at', 'task_id']] }))).toEqual(warned);
		// A feed with no tenant filters on the key alone.
		const shared = { ...SYNC, feeds: [feed({ ...SYNC.feeds[0], tenantColumn: null })] };
		expect(found(database({ indexes: [['organization_id', 'task_id']] }), shared)).toEqual(warned);
	});

	it('says what to write: an entry the schema takes for a key that is a relationship, which is no field', () => {
		const [issue] = databaseIssues(SYNC, database({ indexes: [['organization_id']] }));
		expect(issue!.message).toBe(
			"no index starts with the foreign key task_id, or with organization_id and then task_id, and the feed comments is loaded on demand, often by a key. " +
				"The generated table has one unless the field says 'index: false', so run the migrations, or, to keep that: " +
				'Add `- fields: [task_id]` under `indexes:` on comment, then run entity new and the migrations.',
		);
		const entity = {
			entity: { name: 'comment', plural: 'comments' },
			fields: { body: { type: 'string' } },
			relationships: { task: { type: 'belongs_to', target: 'task', foreign_key: 'task_id' } },
			// Beside an entry it has already.
			...(parse(`indexes:\n  - fields: [body]\n  ${/Add `(.+?)` under/.exec(issue!.message)![1]!}`) as object),
		};
		expect(EntityDefinitionSchema.safeParse(entity).error?.issues ?? []).toEqual([]);
	});

	it("a published table no feed reads is an error: the file ends one of the project's own; the owner decides about any other", () => {
		const published = database({}, {}, [
			{ table: 'old_notes', by: 'entry' },
			{ table: 'shop_orders', by: 'foreign_entry' },
		]);
		expect(found(published)).toEqual([
			['published_unread', 'error', 'old_notes'],
			['published_unread', 'error', 'shop_orders'],
		]);
		const [own, foreign] = databaseIssues(SYNC, published);
		expect(own!.message).toEndWith(' Apply electric.sql, or run ALTER PUBLICATION electric_publication_default DROP TABLE old_notes.');
		expect(foreign!.message).toEndWith(
			" electric.sql takes back only the tables of this project's own entities, so it leaves this. If nothing else needs it, run ALTER PUBLICATION electric_publication_default DROP TABLE shop_orders.",
		);
	});

	it('a publication of everything is made again in one transaction with the file: Postgres refuses to drop one table from it', () => {
		const wide = database({}, {}, [{ table: 'secrets', by: 'wider' }]);
		expect(databaseIssues(SYNC, wide)[0]!.message).toEndWith(
			'Make it again in one step, or changes written in between are lost: `psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1 -c \'DROP PUBLICATION electric_publication_default\' -f <generated>/sync/electric.sql`. ' +
				"If another app's feeds use it, add its file to the same command, with a second `-f`.",
		);
		expect(databaseIssues({ ...SYNC, feeds: [], tables: [] }, { ...wide, tables: [] })[0]!.message).toEndWith(" If no other app's feeds use it, run DROP PUBLICATION electric_publication_default.");
	});

	it('with no feed there is no electric.sql to apply: the statement alone', () => {
		const none = { ...SYNC, feeds: [], tables: [] };
		const issues = databaseIssues(none, { ...database(), tables: [], otherPublished: [{ table: 'notes', by: 'entry' }], otherReadable: [{ table: 'notes', by: 'grant', through: null }] });
		expect(issues.map((i) => i.message.replace(/^.*?\. /, ''))).toEqual([
			'Run REVOKE SELECT ON notes FROM electric_user.',
			'Run ALTER PUBLICATION electric_publication_default DROP TABLE notes.',
		]);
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
			{ table: 'shop_orders', by: 'foreign_grant', through: null },
		];
		const issues = databaseIssues(SYNC, { ...database(), otherReadable });
		expect(issues.map((i) => [i.rule, i.severity, i.name])).toEqual(Array(5).fill(['role_reads_more', 'error', 'electric_user']));
		expect(issues.map((i) => /[Rr]un (.+)\.$/.exec(i.message)?.[1])).toEqual([
			'REVOKE SELECT ON audits, logs FROM electric_user',
			'REVOKE readers FROM electric_user',
			'REVOKE "Staff" FROM electric_user',
			'REVOKE SELECT ON secrets FROM PUBLIC',
			'REVOKE SELECT ON shop_orders FROM electric_user',
		]);
		// The file ends what is on the project's own tables, and says it leaves the rest.
		expect(issues.map((i) => [i.message.includes('Apply electric.sql'), i.message.includes('so it leaves this')])).toEqual([[true, false], [false, false], [false, false], [false, false], [false, true]]);
		// Also when nothing syncs any more: what was granted for a feed is still granted.
		expect(found({ ...database(), tables: [], otherPublished: [], otherReadable }, { ...SYNC, feeds: [], tables: [] })).toHaveLength(5);
	});

	it('with no feed there is nothing for a role to do, so none is asked for', () => {
		expect(found({ ...database(), role: null, tables: [], otherPublished: [], otherReadable: [] }, { ...SYNC, feeds: [], tables: [] })).toEqual([]);
	});

	it('the rules that only warn', () => {
		expect(Object.entries(SYNC_RULES).filter(([, r]) => r.severity === 'warning').map(([k]) => k)).toEqual([
			'junction_rows',
			'on_demand_in_browser',
			'on_demand_follows',
			'foreign_key_index',
		]);
	});
});
