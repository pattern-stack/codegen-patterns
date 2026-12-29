/**
 * Three examples of the entry skill and of a page it sends to, run as they are printed: the page's feed reaches the address
 * the app serves it at, a route of your own filters before it pages, and a row is given to a member and to nobody else.
 */

import { Database } from 'bun:sqlite';
import { describe, test, expect } from 'bun:test';
import { desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import fs from 'node:fs';
import path from 'node:path';

import { refusalOf } from '../../../runtime/commands';
import { MissingReferenceError } from '../../../runtime/db-constraint-errors';
import { WORKSPACE_HEADER, WORKSPACE_SOURCES } from '../../../runtime/subsystems/identity/workspace-sources';
import { SHAPE_PATH } from '../../../runtime/sync/open-feed';
import { consumerSkillsRoot } from '../../cli/commands/skills.js';

/**
 * The page's `ts` block that declares `name`, run without its imports, which `scope` stands in for. Returns `name`.
 */
function example(page: string, name: string, scope: Record<string, unknown>): any {
	const markdown = fs.readFileSync(path.join(consumerSkillsRoot(), 'codegen', page), 'utf-8');
	const declares = new RegExp(`^export (class|function) ${name}\\b`, 'm');
	const block = [...markdown.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).find((code) => declares.test(code));
	if (!block) throw new Error(`${page} has no example that declares ${name}`);
	const js = new Bun.Transpiler({ loader: 'ts' })
		.transformSync(block)
		.replace(/^import .*$/gm, '')
		.replace(/^export /gm, '');
	return new Function(...Object.keys(scope), `${js}\nreturn ${name};`)(...Object.values(scope));
}

describe("live-rows.md's feed", () => {
	const workspaceId = '00000000-0000-4000-8000-000000000001';

	function opened(inPath: boolean) {
		let options: { url: string; headers?: Record<string, unknown> } | undefined;
		class ShapeStream {
			constructor(given: typeof options) {
				options = given;
			}
		}
		class Shape {
			subscribe() {}
		}
		const followTasks = example('live-rows.md', 'followTasks', { Shape, ShapeStream });
		followTasks('https://api.example', workspaceId, inPath, () => {});
		return options!;
	}

	test.each(['header', 'path'] as const)('asks the address the app serves it at, with workspace_from: %s', (from) => {
		const { url, headers = {} } = opened(from === 'path');
		const prefix = WORKSPACE_SOURCES[from]().routePrefix.replace(':workspaceId', workspaceId);
		expect(url).toBe(`https://api.example${prefix}${SHAPE_PATH}`);
		expect(headers[WORKSPACE_HEADER]).toBe(from === 'header' ? workspaceId : undefined);
	});
});

describe("on-hono.md's route of your own", () => {
	const tasks = sqliteTable('tasks', {
		id: text('id').primaryKey(),
		done: integer('done', { mode: 'boolean' }).notNull(),
		createdAt: integer('created_at').notNull(),
	});

	test('finds the open tasks that are older than a page of done ones', async () => {
		const client = new Database(':memory:');
		client.run('create table tasks (id text primary key, done integer not null, created_at integer not null)');
		const db = drizzle({ client });
		// Ten open tasks, then sixty done ones, newer: the first page of all tasks holds no open one.
		await db.insert(tasks).values(
			Array.from({ length: 70 }, (_, i) => ({ id: `task-${i}`, done: i >= 10, createdAt: i })),
		);
		// What the generated `page` does with the two options the example uses: `where`, then the newest first.
		const service = {
			page: async (
				query: { pageSize: number },
				options: { where?: (table: typeof tasks) => ReturnType<typeof eq> },
			) => ({
				items: await db
					.select()
					.from(tasks)
					.where(options.where?.(tasks))
					.orderBy(desc(tasks.createdAt))
					.limit(query.pageSize),
			}),
		};
		class Access {
			require() {}
		}
		const ReportsService = example('on-hono.md', 'ReportsService', {
			Access,
			TaskShapes: { http: { summary: {} } },
			eq,
		});

		const open = await new ReportsService(service).openTasks();

		expect(open).toHaveLength(10);
	});
});

describe("identity.md's row that points at a person", () => {
	test('is given to a member; a stranger is refused as an id that names nobody, and nothing is saved', async () => {
		class Access {
			require() {}
		}
		const AssignService = example('../../docs/consumer/identity.md', 'AssignService', {
			Access,
			MissingReferenceError,
			TaskOutputSchema: {},
			pickOutput: (_schema: unknown, row: unknown) => row,
		});
		const saved: unknown[] = [];
		const service = new AssignService(
			{ update: async (id: string, change: object) => (saved.push([id, change]), { id, ...change }) },
			{ listMembers: async () => [{ user: { id: 'bob' }, role: 'member' }] },
		);

		expect(await service.assign('task-1', 'bob')).toEqual({ id: 'task-1', assigneeId: 'bob' });
		const refused = await service.assign('task-1', 'stranger').catch(refusalOf);

		expect(refused).toMatchObject({ data: { statusCode: 422, code: 'foreign_key_violation' } });
		expect(saved).toEqual([['task-1', { assigneeId: 'bob' }]]);
	});
});
