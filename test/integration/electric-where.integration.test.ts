/**
 * SYNC-0: what Electric takes in a `where`, and what an open feed sees when Electric restarts. Its docs don't settle
 * these, and the printer (`runtime/sync/feed-rule.ts`) and every step after it are built on the answers, so each answer
 * is held here to the letter: an Electric whose answer changed fails by the name of the question.
 *
 * Every rule is asked of Postgres too, with the same text. A refused one returns rows there, so what Electric refused is
 * its form, not a mistake in it; that is also why a test on Postgres alone shows nothing about a feed. An accepted one
 * must hold the rows Postgres returns.
 *
 * `just test-electric`, in CI's integration job. The answers are also in `docs/specs/SYNC-0.md`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Pool } from 'pg';

import type { FeedRule } from '../../runtime/sync/feed-rule';
import { renderElectricSql } from '../../src/emitters/sync';
import { RESTARTS, startElectric, type ElectricStack } from './_electric';
import { askElectric, Feed, type ElectricMessage } from './_feed';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const id = (kind: number, n: number): string => `${kind}0000000-0000-4000-8000-00000000000${n}`;
const CUSTOMER = { live: id(1, 1), deleted: id(1, 2) };
const PROJECT = { one: id(2, 1), two: id(2, 2), deleted: id(2, 3) };
const TASK = { inBoth: id(3, 1), inOne: id(3, 2), inDeleted: id(3, 3), ofOther: id(3, 4) };
const NOTE = { live: id(4, 1), ofDeletedCustomer: id(4, 2) };

const DDL = `
	CREATE TYPE stage AS ENUM ('open', 'done');
	CREATE TABLE customers (id uuid PRIMARY KEY, deleted_at timestamptz);
	CREATE TABLE projects (id uuid PRIMARY KEY, customer_id uuid NOT NULL, parent_id uuid, deleted_at timestamptz);
	CREATE TABLE tasks (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, stage stage NOT NULL, project_id uuid, shared_project_id uuid);
	CREATE TABLE notes (id uuid PRIMARY KEY, task_id uuid NOT NULL);
	INSERT INTO customers VALUES ('${CUSTOMER.live}', NULL), ('${CUSTOMER.deleted}', now());
	INSERT INTO projects VALUES
		('${PROJECT.one}', '${CUSTOMER.live}', NULL, NULL),
		('${PROJECT.two}', '${CUSTOMER.live}', '${PROJECT.two}', NULL),
		('${PROJECT.deleted}', '${CUSTOMER.deleted}', NULL, now());
	INSERT INTO tasks VALUES
		('${TASK.inBoth}', '${TENANT}', 'open', '${PROJECT.one}', '${PROJECT.two}'),
		('${TASK.inOne}', '${TENANT}', 'done', '${PROJECT.one}', NULL),
		('${TASK.inDeleted}', '${TENANT}', 'done', '${PROJECT.deleted}', NULL),
		('${TASK.ofOther}', '${OTHER_TENANT}', 'open', '${PROJECT.one}', '${PROJECT.two}');
	INSERT INTO notes VALUES ('${NOTE.live}', '${TASK.inBoth}'), ('${NOTE.ofDeletedCustomer}', '${TASK.inDeleted}');
`;

let stack: ElectricStack | undefined;
let pool: Pool | undefined;

beforeAll(async () => {
	stack = await startElectric({ ddl: [DDL], electricSql: renderElectricSql({ tables: ['customers', 'notes', 'projects', 'tasks'], unreadTables: [] }) });
	pool = new Pool({ connectionString: stack.databaseUrl });
}, 180_000);

afterAll(async () => {
	await pool?.end();
	await stack?.stop();
}, 60_000);

const rule = (table: string, where: string, ...params: string[]): FeedRule => ({
	table: `"${table}"`,
	where,
	params: Object.fromEntries(params.map((value, i) => [String(i + 1), value])),
});

/** The rows Postgres returns for the same text. */
const postgres = async ({ table, where, params }: FeedRule): Promise<string[]> =>
	(await pool!.query(`SELECT id FROM ${table} WHERE ${where} ORDER BY id`, Object.values(params))).rows.map((row) => row.id);

/** Postgres takes it and returns rows; Electric refuses it with this message. */
async function refused(asked: FeedRule, message: string): Promise<void> {
	expect(await postgres(asked)).not.toEqual([]);
	const { status, body } = await askElectric(stack!, asked);
	expect({ status, body }).toEqual({ status: 400, body: { message: 'Invalid request', errors: { where: [message] } } });
}

/** A feed that holds these rows, as Postgres does. */
async function accepted(asked: FeedRule, ids: string[]): Promise<Feed> {
	const feed = await Feed.open(stack!, asked);
	expect(feed.ids()).toEqual(ids);
	expect(await postgres(asked)).toEqual(ids);
	return feed;
}

/** The open feed moves to these rows, as Postgres does, without starting over. */
async function follows(feed: Feed, change: string, ids: string[]): Promise<void> {
	await pool!.query(change);
	await feed.follow(() => feed.ids().join() === ids.join());
	expect({ change, ids: feed.ids() }).toEqual({ change, ids });
	expect(await postgres(feed.rule)).toEqual(ids);
	expect(feed.refetches).toBe(0);
}

const LIVE_PROJECTS = 'IN (SELECT "id" FROM "projects" WHERE "deleted_at" IS NULL)';
const setProject = (task: string, project: string) => `UPDATE tasks SET project_id = '${project}' WHERE id = '${task}'`;
const setDeleted = (table: string, row: string, value: 'now()' | 'NULL') => `UPDATE ${table} SET deleted_at = ${value} WHERE id = '${row}'`;

describe('what Electric takes in a where', () => {
	it('an enum column: refused as it is, with a literal or a parameter; taken as text', async () => {
		await refused(rule('tasks', `"stage" = 'open'`), 'At location 10: invalid syntax for type enum stage: open');
		await refused(rule('tasks', '"stage" = $1', 'open'), 'At location 10: invalid syntax for type enum stage: open');
		await refused(rule('tasks', `"stage" = 'open'::stage`), 'At location 18: unsupported type stage');
		await accepted(rule('tasks', `"stage"::text = 'open'`), [TASK.inBoth, TASK.ofOther]);
		await accepted(rule('tasks', '"stage"::text = $1', 'open'), [TASK.inBoth, TASK.ofOther]);
	});

	it("a column named with its table: refused, so a rule names the feed's own columns bare", async () => {
		await refused(rule('tasks', '"tasks"."tenant_id" = $1', TENANT), 'At location 0: unknown reference tasks.tenant_id');
	});

	it('EXISTS (SELECT …): refused, and so is any subquery that reads the outer row', async () => {
		await refused(
			rule('tasks', 'EXISTS (SELECT "id" FROM "projects" WHERE "deleted_at" IS NULL)'),
			'At location 0: only `value IN (SELECT ...)` sublinks are supported right now',
		);
		await refused(
			rule('tasks', 'EXISTS (SELECT "id" FROM "projects" WHERE "id" = "project_id")'),
			'At location 49: unknown reference project_id',
		);
		await refused(
			rule('tasks', '"project_id" IN (SELECT "id" FROM "projects" WHERE "id" = "project_id")'),
			'At location 58: unknown reference project_id',
		);
	});

	it('= (SELECT …): refused', async () => {
		await refused(
			rule('tasks', `"project_id" = (SELECT "id" FROM "projects" WHERE "id" = '${PROJECT.one}')`),
			'At location 15: only `value IN (SELECT ...)` sublinks are supported right now',
		);
	});

	it('two IN (SELECT …) joined by OR, inside an AND: taken, and followed live', async () => {
		const either = `("project_id" IS NOT NULL AND "project_id" ${LIVE_PROJECTS}) OR ("shared_project_id" IS NOT NULL AND "shared_project_id" ${LIVE_PROJECTS})`;
		const feed = await accepted(rule('tasks', `"tenant_id" = $1 AND (${either})`, TENANT), [TASK.inBoth, TASK.inOne]);
		// One arm goes: the task the other arm still holds stays.
		await follows(feed, setDeleted('projects', PROJECT.one, 'now()'), [TASK.inBoth]);
		await follows(feed, setDeleted('projects', PROJECT.two, 'now()'), []);
		await follows(feed, setDeleted('projects', PROJECT.one, 'NULL'), [TASK.inBoth, TASK.inOne]);
		// The row itself moves out of a project that is there, into one that is not, and that one comes back.
		await follows(feed, setProject(TASK.inOne, PROJECT.two), [TASK.inBoth]);
		await follows(feed, setDeleted('projects', PROJECT.two, 'NULL'), [TASK.inBoth, TASK.inOne]);
		await follows(feed, setProject(TASK.inOne, PROJECT.one), [TASK.inBoth, TASK.inOne]);
	}, 60_000);

	/**
	 * The one answer that is a defect of Electric's, and it is silent. When a row that a subquery reads comes back,
	 * Electric asks Postgres for the rows it brings: `WHERE (the rule now) AND NOT (the rule before)`. A null in a
	 * comparison makes the second half unknown, not true, so the row is not returned: it never arrives, and opening the
	 * feed again does not bring it. A rule with a subquery therefore keeps every null out of every comparison.
	 */
	const NULLS = [
		{
			where: 'the column of the other OR arm, a subquery',
			loses: `"project_id" ${LIVE_PROJECTS} OR "shared_project_id" ${LIVE_PROJECTS}`,
			keeps: `"project_id" ${LIVE_PROJECTS} OR ("shared_project_id" IS NOT NULL AND "shared_project_id" ${LIVE_PROJECTS})`,
		},
		{
			where: "the column of the other OR arm, a test on the row's own column",
			loses: `"project_id" ${LIVE_PROJECTS} OR "shared_project_id" = '${PROJECT.deleted}'`,
			keeps: `"project_id" ${LIVE_PROJECTS} OR ("shared_project_id" IS NOT NULL AND "shared_project_id" = '${PROJECT.deleted}')`,
		},
		{
			where: 'what the subquery selects, with one arm only',
			loses: '"project_id" IN (SELECT "parent_id" FROM "projects" WHERE "deleted_at" IS NULL)',
			keeps: '"project_id" IN (SELECT "parent_id" FROM "projects" WHERE "deleted_at" IS NULL AND "parent_id" IS NOT NULL)',
		},
	];
	it.each(NULLS)('a null in $where: the row is lost when its project comes back, unless the rule says IS NOT NULL', async ({ loses, keeps }) => {
		// Project two is its own parent, project one has none. Task `inOne` is in two, and shared with none.
		await pool!.query(setProject(TASK.inOne, PROJECT.two));
		const whole = await postgres(rule('tasks', keeps));
		expect(whole).toContain(TASK.inOne);
		const losing = await accepted(rule('tasks', loses), whole);
		const keeping = await accepted(rule('tasks', keeps), whole);

		const without = whole.filter((task) => task !== TASK.inOne);
		for (const feed of [losing, keeping]) await follows(feed, setDeleted('projects', PROJECT.two, 'now()'), without);
		await follows(keeping, setDeleted('projects', PROJECT.two, 'NULL'), whole);

		expect(await postgres(losing.rule)).toEqual(whole);
		expect(await losing.follow(() => losing.ids().join() === whole.join(), 1_500)).toBe(false);
		expect(losing.ids()).toEqual(without);
		expect((await Feed.open(stack!, losing.rule)).ids()).toEqual(without);
		await pool!.query(setProject(TASK.inOne, PROJECT.one));
	}, 60_000);

	it('IN (SELECT …) nested three deep: taken, and a change at the far end is followed live', async () => {
		const feed = await accepted(
			rule(
				'notes',
				'"task_id" IN (SELECT "id" FROM "tasks" WHERE "project_id" IN (SELECT "id" FROM "projects" WHERE "customer_id" IN ' +
					'(SELECT "id" FROM "customers" WHERE "deleted_at" IS NULL)))',
			),
			[NOTE.live],
		);
		await follows(feed, setDeleted('customers', CUSTOMER.live, 'now()'), []);
		await follows(feed, setDeleted('customers', CUSTOMER.deleted, 'NULL'), [NOTE.ofDeletedCustomer]);
		await follows(feed, setDeleted('customers', CUSTOMER.live, 'NULL'), [NOTE.live, NOTE.ofDeletedCustomer]);
		await follows(feed, setDeleted('customers', CUSTOMER.deleted, 'now()'), [NOTE.live]);
	}, 60_000);
});

describe('what an open feed sees when Electric restarts', () => {
	it.each(Object.keys(RESTARTS) as (keyof typeof RESTARTS)[])('%s, over the disk it had', async (how) => {
		const own = await accepted(rule('tasks', '"tenant_id" = $1', TENANT), [TASK.inBoth, TASK.inOne, TASK.inDeleted]);
		const subquery = await accepted(rule('tasks', `"project_id" ${LIVE_PROJECTS}`), [TASK.inBoth, TASK.inOne, TASK.ofOther]);
		const feeds = [own, subquery];

		// Both feeds are waiting for a change when Electric goes: the request ends with no answer.
		const waiting = feeds.map((feed) =>
			askElectric(stack!, feed.rule, feed.position, { live: true }).then(
				() => 'answered',
				() => 'cut',
			),
		);
		await Bun.sleep(250);
		await stack!.restartElectric(how);
		expect(await Promise.all(waiting)).toEqual(['cut', 'cut']);
		await pool!.query(`UPDATE tasks SET stage = 'open' WHERE id = '${TASK.inOne}'`);

		// A rule on the row's own columns: the same feed, from where it was, with only what changed since.
		// (A change an earlier round made late may stand before it, so the last two messages are read.)
		const carriedOn = await askElectric(stack!, own.rule, own.position, { live: true });
		expect(carriedOn).toMatchObject({ status: 200, next: { handle: own.position.handle! } });
		expect((carriedOn.body as ElectricMessage[]).slice(-2)).toMatchObject([
			{ value: { id: TASK.inOne, stage: 'open' }, headers: { operation: 'update' } },
			{ headers: { control: 'up-to-date' } },
		]);
		expect((carriedOn.body as ElectricMessage[]).every(({ headers }) => headers.operation !== 'insert')).toBe(true);

		// A rule with a subquery: the feed is gone. Electric names the one that replaces it, and the browser loads it whole.
		const startOver = await askElectric(stack!, subquery.rule, subquery.position);
		expect(startOver).toMatchObject({ status: 409, body: [{ headers: { control: 'must-refetch' } }] });
		expect(startOver.next.handle).toBeString();
		expect(startOver.next.handle).not.toBe(subquery.position.handle!);

		await pool!.query(`UPDATE tasks SET stage = 'done' WHERE id = '${TASK.inOne}'`);
		for (const feed of feeds) {
			await feed.catchUp();
			expect(feed.ids()).toEqual(await postgres(feed.rule));
		}
		expect(feeds.map((feed) => feed.refetches)).toEqual([0, 1]);
	}, 60_000);
});
