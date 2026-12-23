/**
 * SYNC-0: the generated repository and a caller's Electric feed hold the rows that caller may read, on a real Postgres and
 * a real Electric. Both sides are generated from `test/fixtures/sync`: the repository prints its own flags, the manifest
 * carries the scope the feed's rule is printed from. The guard and what it refuses are in `_same-rows.ts`.
 *
 * To hold another entity to it, add its YAML to the fixture and a case to `CASES`. The case runs once as it is, and once
 * with each of its scope's tests taken out of the printer, which the guard must report by the rows that test alone hides.
 *
 * `just test-electric`, in CI's integration job. Without Docker it fails.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { getTableName } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';

import type { TableScope } from '../../runtime/base-classes/scope-filters';
import { feedRule } from '../../runtime/sync/feed-rule';
import { startElectric, type ElectricStack } from './_electric';
import { Feed } from './_feed';
import { eachTestMissing, hiddenOnlyBy, sameRows, WrongRowsError, type SameRowsCase, type World } from './_same-rows';
import { generateSyncProject } from './_sync-project';

const project = await generateSyncProject();

let stack: ElectricStack | undefined;
let pool: Pool | undefined;
let world: World;

beforeAll(async () => {
	stack = await startElectric();
	pool = new Pool({ connectionString: stack.databaseUrl });
	for (const statement of await project.ddl()) await pool.query(statement);
	world = { stack, db: project.database(pool) };
}, 180_000);

afterAll(async () => {
	await pool?.end();
	await stack?.stop();
}, 60_000);

/** A write from outside the app: the guard is about reads, and a feed follows the database whoever writes. */
const write = (sql: string, ...values: string[]) => () => pool!.query(sql, values);

const TENANT_A = 'aaaaaaaa-0000-4000-8000-000000000000';
const TENANT_B = 'bbbbbbbb-0000-4000-8000-000000000000';
const A = 'a member of tenant A';
const B = 'a member of tenant B';
const SYSTEM = 'the system partition';
const EVERYONE = 'support, across tenants';

const TASK = {
	a1: 'a0000000-0000-4000-8000-000000000001',
	a2: 'a0000000-0000-4000-8000-000000000002',
	aDeleted: 'a0000000-0000-4000-8000-000000000003',
	b1: 'b0000000-0000-4000-8000-000000000001',
	bDeleted: 'b0000000-0000-4000-8000-000000000002',
};
const LABEL = {
	one: 'c0000000-0000-4000-8000-000000000001',
	added: 'c0000000-0000-4000-8000-000000000002',
};

const byTable = (a: TableScope<PgTable>, b: TableScope<PgTable>): number => getTableName(a.table).localeCompare(getTableName(b.table));

const CASES: SameRowsCase[] = [
	{
		entity: 'task',
		scope: project.scopes.tasks!,
		list: () => project.repository('TaskRepository', world.db).list(),
		callers: { [A]: { userId: 'user-a', tenantId: TENANT_A }, [B]: { userId: 'user-b', tenantId: TENANT_B } },
		seed: write(
			`INSERT INTO app_tasks (id, title, workspace_id, deleted_at) VALUES
				('${TASK.a1}', 'one', $1, NULL), ('${TASK.a2}', 'two', $1, NULL), ('${TASK.aDeleted}', 'gone', $1, now()),
				('${TASK.b1}', 'one', $2, NULL), ('${TASK.bDeleted}', 'gone', $2, now())`,
			TENANT_A,
			TENANT_B,
		),
		rows: {
			[TASK.a1]: { [A]: 'visible', [B]: ['tenantScoped'] },
			[TASK.a2]: { [A]: 'visible', [B]: ['tenantScoped'] },
			[TASK.aDeleted]: { [A]: ['softDelete'], [B]: ['tenantScoped', 'softDelete'] },
			[TASK.b1]: { [A]: ['tenantScoped'], [B]: 'visible' },
			[TASK.bDeleted]: { [A]: ['tenantScoped', 'softDelete'], [B]: ['softDelete'] },
		},
		changes: [
			{
				name: "tenant A's task is deleted",
				apply: write('UPDATE app_tasks SET deleted_at = now() WHERE id = $1', TASK.a1),
				visible: { [A]: [TASK.a2], [B]: [TASK.b1] },
			},
			{
				name: 'it is restored',
				apply: write('UPDATE app_tasks SET deleted_at = NULL WHERE id = $1', TASK.a1),
				visible: { [A]: [TASK.a1, TASK.a2], [B]: [TASK.b1] },
			},
			{
				name: 'it moves to tenant B',
				apply: write('UPDATE app_tasks SET workspace_id = $2 WHERE id = $1', TASK.a1, TENANT_B),
				visible: { [A]: [TASK.a2], [B]: [TASK.a1, TASK.b1] },
			},
			{
				name: 'it moves back',
				apply: write('UPDATE app_tasks SET workspace_id = $2 WHERE id = $1', TASK.a1, TENANT_A),
				visible: { [A]: [TASK.a1, TASK.a2], [B]: [TASK.b1] },
			},
		],
	},
	{
		// No tenants: every caller reads every row, the two that a tenant-scoped table refuses included.
		entity: 'label',
		scope: project.scopes.labels!,
		list: () => project.repository('LabelRepository', world.db).list(),
		callers: {
			[A]: { userId: 'user-a', tenantId: TENANT_A },
			[SYSTEM]: { tenantId: null },
			[EVERYONE]: { userId: 'user-s', tenantId: TENANT_A, tenantScope: 'all' },
		},
		seed: write(`INSERT INTO app_labels (id, name) VALUES ('${LABEL.one}', 'one')`),
		rows: { [LABEL.one]: { [A]: 'visible', [SYSTEM]: 'visible', [EVERYONE]: 'visible' } },
		changes: [
			{
				name: 'a label is added',
				apply: write(`INSERT INTO app_labels (id, name) VALUES ('${LABEL.added}', 'two')`),
				visible: { [A]: Object.values(LABEL), [SYSTEM]: Object.values(LABEL), [EVERYONE]: Object.values(LABEL) },
			},
			{
				name: 'it is removed',
				apply: write('DELETE FROM app_labels WHERE id = $1', LABEL.added),
				visible: { [A]: [LABEL.one], [SYSTEM]: [LABEL.one], [EVERYONE]: [LABEL.one] },
			},
		],
	},
];

it('every generated entity has a case', () => {
	expect(CASES.map((c) => c.scope).sort(byTable)).toEqual(Object.values(project.scopes).sort(byTable));
});

/** What the guard throws, or null when it passes. */
const thrown = (run: Promise<void>): Promise<unknown> => run.then(() => null, (error: unknown) => error);

for (const c of CASES) {
	describe(`the feed and the repository, for a ${c.entity}`, () => {
		beforeAll(() => c.seed());

		it('hold the rows each caller may read, at the first read and after every change', () => sameRows(world, c), 60_000);

		for (const { test, scope } of eachTestMissing(c.scope)) {
			it(`a rule without ${test} is reported, by exactly the rows that test alone hides`, async () => {
				for (const [caller, requester] of Object.entries(c.callers)) {
					const one = { ...c, callers: { [caller]: requester } };
					const error = await thrown(sameRows(world, one, (_scope, ...rest) => feedRule(scope, ...rest)));
					expect(error).toBeInstanceOf(WrongRowsError);
					expect(error).toMatchObject({
						entity: c.entity,
						caller,
						feed: { extra: hiddenOnlyBy(c, caller, test), missing: [] },
						repository: { extra: [], missing: [] },
					});
				}
			}, 60_000);
		}
	});
}

// After the cases: the tasks are there, as their seed left them.
describe('the guard', () => {
	const [task] = CASES as [SameRowsCase];

	it('names the entity, the caller, the rows and the rule', async () => {
		const noTenant = eachTestMissing(task.scope).find(({ test }) => test === 'tenantScoped')!.scope;
		await expect(sameRows(world, task, (_scope, ...rest) => feedRule(noTenant, ...rest))).rejects.toThrow(
			[
				'task, read by a member of tenant A, at the first read: not the rows the case lists.',
				`  the feed: has ${TASK.b1}, which they must not read`,
				'  the repository: as listed',
				'  the feed\'s rule: "deleted_at" IS NULL',
			].join('\n'),
		);
	});

	it('reports a test both sides lost, which leaves them equal', async () => {
		// A repository and a rule that agree, and both read a row the case says is hidden: as if soft delete had been dropped
		// before either was rendered. Undeleting the row gives exactly that, without a second generator.
		// Electric learns of a write a moment after Postgres has it, so each is followed in an open feed before anything reads.
		const feed = await Feed.open(stack!, feedRule(task.scope, task.callers[A]!, 'task'));
		const setDeleted = async (value: 'now()' | 'NULL') => {
			await write(`UPDATE app_tasks SET deleted_at = ${value} WHERE id = $1`, TASK.aDeleted)();
			expect(await feed.follow(() => feed.ids().includes(TASK.aDeleted) === (value === 'NULL'))).toBe(true);
		};
		await setDeleted('NULL');
		const error = await thrown(sameRows(world, task));
		await setDeleted('now()');
		expect(error).toBeInstanceOf(WrongRowsError);
		expect(error).toMatchObject({ caller: A, feed: { extra: [TASK.aDeleted] }, repository: { extra: [TASK.aDeleted] } });
	});

	it('refuses a case that lists too little, or has no row for a test', async () => {
		const { [TASK.b1]: _unlisted, ...rows } = task.rows;
		await expect(sameRows(world, { ...task, rows })).rejects.toThrow(
			`the task case shows nothing: the table has ${TASK.b1}, which it doesn't list`,
		);
		const both = { ...task.rows, [TASK.aDeleted]: { [A]: ['tenantScoped', 'softDelete'], [B]: ['tenantScoped'] } };
		await expect(sameRows(world, { ...task, rows: both })).rejects.toThrow(
			'the task case shows nothing: no row is hidden from a member of tenant A by softDelete alone',
		);
	});
});

describe('a feed opened with a printed rule', () => {
	it('is one feed for two members of a tenant, and another for another tenant', async () => {
		const open = (tenantId: string, userId: string) => Feed.open(stack!, feedRule(project.scopes.tasks!, { tenantId, userId }, 'task'));
		const [one, two, other] = await Promise.all([open(TENANT_A, 'user-a'), open(TENANT_A, 'user-c'), open(TENANT_B, 'user-b')]);
		expect(two.position.handle).toBe(one.position.handle!);
		expect(other.position.handle).not.toBe(one.position.handle!);
	});
});
