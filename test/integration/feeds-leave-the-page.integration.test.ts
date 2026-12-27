/**
 * A row leaves the page once its reader may no longer see it, and comes back when the change is undone: on a real Postgres
 * and a real Electric, through the client a generated frontend installs, for feeds loaded whole. The rules are printed by
 * the generator from `test/fixtures/sync-follows`, and the client's packages are installed into a folder of their own from
 * the frontend's own list, so this follows every change of the pins.
 *
 * That the printed rules hold the rows the repository reads is `feed-follows`'s subject. This one's is the page: after each
 * change it holds every row its rule allows, and no other. The changes are made together, each to rows of its own.
 *
 * `just test-electric`, in CI's integration job. Without Docker it fails; the client's packages come from npm.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';

import { feedRule, type FeedRule } from '../../runtime/sync/feed-rule';
import { mergeFrontendDeps } from '../../src/cli/shared/init-scaffold';
import { startElectric, type ElectricStack } from './_electric';
import { generateSyncProject } from './_sync-project';

const project = await generateSyncProject('sync-follows');

const TENANT_A = 'aaaaaaaa-0000-4000-8000-000000000000';
const TENANT_B = 'bbbbbbbb-0000-4000-8000-000000000000';

/** The feeds the page opens, each read by a member of tenant A: the generated scope, and the columns that name a row. */
const FEEDS = {
	lessons: { scope: 'lessons', key: ['id'] },
	lesson_notes: { scope: 'lesson_notes', key: ['id'] },
	materials: { scope: 'materials', key: ['id'] },
	course_students: { scope: 'courseStudents', key: ['course_id', 'student_id'] },
} as const;
type FeedName = keyof typeof FEEDS;

const rules = Object.fromEntries(
	Object.entries(FEEDS).map(([name, { scope }]) => [name, feedRule(project.scopes[scope]!, { userId: 'user-a', tenantId: TENANT_A }, name)]),
) as Record<FeedName, FeedRule>;

/** Ids by what they are and which case they belong to. */
const id = (kind: number, n: number): string => `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const course = (n: number) => id(1, n);
const lesson = (n: number) => id(2, n);
const note = (n: number) => id(3, n);
const student = (n: number) => id(4, n);
const material = (n: number) => id(5, n);
const OTHER_COURSE = id(1, 99);
const ROWS = [1, 2, 3, 4, 5, 6, 7, 8];

const values = (row: (n: number) => string) => ROWS.map(row).join(', ');
const insertNote = (n: number) => `INSERT INTO app_lesson_notes (id, workspace_id, body, lesson_id) VALUES ('${note(n)}', '${TENANT_A}', 'any', '${lesson(n)}')`;
const insertLesson = (n: number) =>
	`INSERT INTO app_lessons (id, workspace_id, name, course_id) VALUES ('${lesson(n)}', '${TENANT_A}', 'any', '${course(n)}')`;

/** One course, lesson, note, student, handout and link for each number; and a course of tenant B with a lesson. */
const SEED = [
	`INSERT INTO app_courses (id, workspace_id, name) VALUES ${values((n) => `('${course(n)}', '${TENANT_A}', 'any')`)}, ('${OTHER_COURSE}', '${TENANT_B}', 'any')`,
	...ROWS.map(insertLesson),
	// Lesson 3 is moved to another tenant, which a lesson with a note can't be: its note is pinned to its tenant.
	...ROWS.filter((n) => n !== 3).map(insertNote),
	`INSERT INTO app_students (id, workspace_id, name) VALUES ${values((n) => `('${student(n)}', '${TENANT_A}', 'any')`)}`,
	`INSERT INTO app_course_students (course_id, student_id) VALUES ${values((n) => `('${course(n)}', '${student(n)}')`)}`,
	`INSERT INTO app_materials (id, workspace_id, kind, name) VALUES ${values((n) => `('${material(n)}', '${TENANT_A}', 'handout', 'any')`)}`,
	`INSERT INTO app_handouts (id, workspace_id, pages, course_id) VALUES ${values((n) => `('${material(n)}', '${TENANT_A}', 3, '${course(n)}')`)}`,
	`INSERT INTO app_lessons (id, workspace_id, name, course_id) VALUES ('${lesson(99)}', '${TENANT_B}', 'any', '${OTHER_COURSE}')`,
];

const hide = (table: string, row: string) => `UPDATE ${table} SET deleted_at = now() WHERE id = '${row}'`;
const show = (table: string, row: string) => `UPDATE ${table} SET deleted_at = NULL WHERE id = '${row}'`;
const link = (n: number) => `${course(n)}:${student(n)}`;

interface Case {
	name: string;
	apply: string[];
	undo: string[];
	/** The rows that leave with the change and come back with the undo. */
	rows: [FeedName, string][];
}

const CASES: Case[] = [
	{
		name: 'it is soft-deleted',
		apply: [hide('app_lessons', lesson(1))],
		undo: [show('app_lessons', lesson(1))],
		rows: [['lessons', lesson(1)], ['lesson_notes', note(1)]],
	},
	{
		name: 'it is deleted for good',
		apply: [`DELETE FROM app_lessons WHERE id = '${lesson(2)}'`],
		undo: [insertLesson(2), insertNote(2)],
		rows: [['lessons', lesson(2)], ['lesson_notes', note(2)]],
	},
	{
		name: 'it moves to another tenant',
		apply: [`UPDATE app_lessons SET workspace_id = '${TENANT_B}', course_id = '${OTHER_COURSE}' WHERE id = '${lesson(3)}'`],
		undo: [`UPDATE app_lessons SET workspace_id = '${TENANT_A}', course_id = '${course(3)}' WHERE id = '${lesson(3)}'`],
		rows: [['lessons', lesson(3)]],
	},
	{
		name: 'its owner is hidden',
		apply: [hide('app_courses', course(4))],
		undo: [show('app_courses', course(4))],
		rows: [['lessons', lesson(4)]],
	},
	{
		name: 'the owner of its owner is hidden',
		apply: [hide('app_courses', course(5))],
		undo: [show('app_courses', course(5))],
		rows: [['lesson_notes', note(5)]],
	},
	{
		name: 'the first end of its link is hidden',
		apply: [hide('app_courses', course(6))],
		undo: [show('app_courses', course(6))],
		rows: [['course_students', link(6)]],
	},
	{
		name: 'the second end of its link moves to another tenant',
		apply: [`UPDATE app_students SET workspace_id = '${TENANT_B}' WHERE id = '${student(7)}'`],
		undo: [`UPDATE app_students SET workspace_id = '${TENANT_A}' WHERE id = '${student(7)}'`],
		rows: [['course_students', link(7)]],
	},
	{
		name: 'the kind behind a base row is hidden',
		apply: [hide('app_courses', course(8))],
		undo: [show('app_courses', course(8))],
		rows: [['materials', material(8)]],
	},
];

type Held = Record<FeedName, string[]>;

let stack: ElectricStack | undefined;
let pool: Pool | undefined;
let folder: string | undefined;
let page: { read(): Promise<Held>; close(): void } | undefined;

/** The page's packages, installed as an app installs them: the frontend's list and its `overrides`, from npm. */
async function install(into: string): Promise<void> {
	writeFileSync(join(into, 'package.json'), mergeFrontendDeps('{ "name": "page", "private": true, "type": "module" }').content);
	copyFileSync(join(import.meta.dir, '_feed-page.ts'), join(into, 'page.ts'));
	const run = Bun.spawn(['bun', 'install'], { cwd: into, stdout: 'pipe', stderr: 'pipe' });
	if ((await run.exited) !== 0) throw new Error(`bun install failed:\n${await new Response(run.stderr).text()}`);
}

/** Starts the page with every feed open and loaded. */
async function openPage(into: string, url: string): Promise<NonNullable<typeof page>> {
	const feeds = Object.fromEntries(Object.entries(FEEDS).map(([name, { key }]) => [name, { ...rules[name as FeedName], key }]));
	let answer: (message: { ready?: true; rows?: Held }) => void = () => {};
	const next = () => new Promise<{ rows?: Held }>((resolve) => (answer = resolve));
	const ready = next();
	const child = Bun.spawn(['bun', 'run', 'page.ts', JSON.stringify({ url, feeds })], {
		cwd: into,
		stdout: 'inherit',
		stderr: 'inherit',
		ipc: (message) => answer(message),
	});
	const gone = child.exited.then((code): never => {
		throw new Error(`the page ended (${code})`);
	});
	gone.catch(() => {});
	await Promise.race([ready, gone]);
	return {
		async read() {
			const answered = next();
			child.send('rows');
			return (await Promise.race([answered, gone])).rows!;
		},
		close: () => child.kill(),
	};
}

/** The rows each feed's rule allows, by what Postgres holds now. */
async function allowed(): Promise<Held> {
	const held = await Promise.all(
		Object.entries(FEEDS).map(async ([name, { key }]) => {
			const { table, where, params } = rules[name as FeedName];
			const numbers = Object.keys(params).sort((a, b) => Number(a) - Number(b));
			const named = key.map((column) => `"${column}"::text`).join(` || ':' || `);
			const { rows } = await pool!.query(`SELECT ${named} AS name FROM ${table}${where ? ` WHERE ${where}` : ''}`, numbers.map((n) => params[n]));
			return [name, rows.map((row) => row.name as string).sort()];
		}),
	);
	return Object.fromEntries(held) as Held;
}

/** What the page holds beyond its rules, and what it lacks. */
const differences = (held: Held, rows: Held): string[] =>
	(Object.keys(FEEDS) as FeedName[]).flatMap((feed) => [
		...held[feed].filter((row) => !rows[feed].includes(row)).map((row) => `${feed} holds ${row}, which it may not`),
		...rows[feed].filter((row) => !held[feed].includes(row)).map((row) => `${feed} lacks ${row}`),
	]);

/** Asks the page until it answers as `there` wants, or for 10 seconds; says what it held last. */
async function watch(there: (held: Held) => boolean): Promise<Held> {
	for (const giveUp = Date.now() + 10_000; ; await Bun.sleep(50)) {
		const held = await page!.read();
		if (there(held) || Date.now() > giveUp) return held;
	}
}

const has = (held: Held, [feed, row]: [FeedName, string]) => held[feed].includes(row);
const run = async (statements: string[]) => {
	for (const statement of statements) await pool!.query(statement);
};

beforeAll(async () => {
	folder = mkdtempSync(join(tmpdir(), 'codegen-feed-page-'));
	const installed = install(folder);
	stack = await startElectric({ ddl: [...(await project.ddl()), ...SEED], electricSql: project.electricSql });
	pool = new Pool({ connectionString: stack.databaseUrl });
	await installed;
	page = await openPage(folder, stack.shapeUrl().toString());
}, 180_000);

afterAll(async () => {
	page?.close();
	await pool?.end();
	await stack?.stop();
	if (folder) rmSync(folder, { recursive: true, force: true });
}, 60_000);

describe('a page with feeds loaded whole', () => {
	it('holds what its rules allow, the rows of every case among them', async () => {
		const rows = await allowed();
		const held = await watch((now) => differences(now, rows).length === 0);
		expect(differences(held, rows)).toEqual([]);
		for (const { rows: mine } of CASES) expect(mine.filter((row) => !has(held, row))).toEqual([]);
	}, 30_000);

	describe('after a change', () => {
		let held: Held;
		beforeAll(async () => {
			await Promise.all(CASES.map((c) => run(c.apply)));
			const rows = await allowed();
			held = await watch((now) => differences(now, rows).length === 0);
		}, 30_000);

		for (const c of CASES) {
			it(`lets a row go when ${c.name}`, () => {
				expect(c.rows.filter((row) => has(held, row))).toEqual([]);
			});
		}

		it('holds every row its rules still allow, and no other', async () => {
			expect(differences(held, await allowed())).toEqual([]);
		});
	});

	describe('after the change is undone', () => {
		let held: Held;
		beforeAll(async () => {
			await Promise.all(CASES.map((c) => run(c.undo)));
			const rows = await allowed();
			held = await watch((now) => differences(now, rows).length === 0);
		}, 30_000);

		for (const c of CASES) {
			it(`has the row again after: ${c.name}`, () => {
				expect(c.rows.filter((row) => !has(held, row))).toEqual([]);
			});
		}

		it('holds every row its rules allow, and no other', async () => {
			expect(differences(held, await allowed())).toEqual([]);
		});
	});
});
