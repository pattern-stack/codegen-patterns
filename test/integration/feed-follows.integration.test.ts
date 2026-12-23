/**
 * SYNC-4: rows that are read only while another row is. The feeds of a part, a part of a part, a family child, a family child
 * whose base is itself a part, and a link hold the rows the generated repository returns, on a real Postgres and a real
 * Electric, and follow the other row while they are open.
 *
 * Generated from a project of its own, `test/fixtures/sync-follows`: every entity in it syncs, and so its junction does. The
 * guard is SYNC-0's (`_same-rows.ts`). Electric sees only what the generated `electric.sql` publishes, so a followed table left
 * out of it would leave a feed that never moves, and turn a case red.
 *
 * The cases share one set of rows, written once: two tenants, each with two courses it has and one it deleted. An id shows
 * its tenant and what it is, and the case says what hides the row from each tenant's member.
 *
 * `just test-electric`, in CI's integration job. Without Docker it fails.
 */
import { afterAll, beforeAll, expect, it } from 'bun:test';
import { Pool } from 'pg';

import { startElectric, type ElectricStack } from './_electric';
import { FOLLOWED_TESTS, holdCase, testsOf } from './_hold-case';
import type { RowChange, SameRowsCase, World } from './_same-rows';
import { generateSyncProject } from './_sync-project';

const project = await generateSyncProject('sync-follows');

let stack: ElectricStack | undefined;
let pool: Pool | undefined;
let world: World;

beforeAll(async () => {
	stack = await startElectric({ ddl: await project.ddl(), electricSql: project.electricSql });
	pool = new Pool({ connectionString: stack.databaseUrl });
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
const CALLERS = { [A]: { userId: 'user-a', tenantId: TENANT_A }, [B]: { userId: 'user-b', tenantId: TENANT_B } };

/** An id that shows the tenant it was written for, what it is, and which one: `a2000001-…` is tenant A's first lesson. */
const id = (tenant: 'a' | 'b', digit: number, n: number): string => `${tenant}${digit}00000${n}-0000-4000-8000-000000000000`;
const KIND = { course: 1, lesson: 2, note: 3, gathering: 4, exercise: 5, student: 6 } as const;
const rowsOf = (tenant: 'a' | 'b') => {
	const row = (kind: keyof typeof KIND, n: number) => id(tenant, KIND[kind], n);
	return {
		course: { one: row('course', 1), two: row('course', 2), deleted: row('course', 3) },
		// One in each course, and one that is deleted itself.
		lesson: { one: row('lesson', 1), two: row('lesson', 2), ofDeleted: row('lesson', 3), deleted: row('lesson', 4) },
		// One on each lesson.
		note: { one: row('note', 1), two: row('note', 2), ofDeletedCourse: row('note', 3), ofDeletedLesson: row('note', 4) },
		gathering: { one: row('gathering', 1), two: row('gathering', 2), deleted: row('gathering', 3) },
		exercise: { one: row('exercise', 1), two: row('exercise', 2), ofDeleted: row('exercise', 3), deleted: row('exercise', 4) },
		student: row('student', 1),
	};
};
const a = rowsOf('a');
const b = rowsOf('b');

/** What each tenant's member gets of a row, given what hides the row from its own tenant's: the other never reads it. */
const own = (
	pick: (rows: typeof a) => Readonly<Record<string, readonly string[]>>,
): Record<string, Record<string, 'visible' | readonly string[]>> =>
	Object.fromEntries(
		([[pick(a), A, B], [pick(b), B, A]] as const).flatMap(([rows, member, other]) =>
			Object.entries(rows).map(([row, hidden]) => [row, { [member]: hidden.length === 0 ? 'visible' : hidden, [other]: ['tenantScoped', ...hidden] }]),
		),
	);

let written: Promise<unknown> | undefined;
const seed = () => (written ??= write(seedSql())());
const list = (repository: string) => () => project.repository(repository, world.db).list();

const deleted = (table: string, row: string) => write(`UPDATE ${table} SET deleted_at = now() WHERE id = $1`, row);
const restored = (table: string, row: string) => write(`UPDATE ${table} SET deleted_at = NULL WHERE id = $1`, row);
/** A row is deleted, and restored: what each caller reads without it, and with it. */
const goneAndBack = (what: string, table: string, row: string, without: RowChange['visible'], all: RowChange['visible']): RowChange[] => [
	{ name: `${what} is deleted`, apply: deleted(table, row), visible: without },
	{ name: `${what} is restored`, apply: restored(table, row), visible: all },
];

const lessons = { [A]: [a.lesson.one, a.lesson.two], [B]: [b.lesson.one, b.lesson.two] };
const notes = { [A]: [a.note.one, a.note.two], [B]: [b.note.one, b.note.two] };
const workshops = { [A]: [a.gathering.one, a.gathering.two], [B]: [b.gathering.one, b.gathering.two] };
const quizzes = { [A]: [a.exercise.one, a.exercise.two], [B]: [b.exercise.one, b.exercise.two] };
const link = (course: string, student: string) => `${course}/${student}`;
const links = {
	[A]: [link(a.course.one, a.student), link(a.course.two, a.student)],
	[B]: [link(b.course.one, b.student), link(b.course.two, b.student)],
};

const CASES: SameRowsCase[] = [
	{
		entity: 'lesson',
		scope: project.scopes.lessons!,
		list: list('LessonRepository'),
		callers: CALLERS,
		seed,
		rows: own(({ lesson }) => ({
			[lesson.one]: [],
			[lesson.two]: [],
			[lesson.ofDeleted]: ['ownerScope.softDelete'],
			[lesson.deleted]: ['softDelete'],
		})),
		changes: [
			...goneAndBack("its course", 'app_courses', a.course.one, { ...lessons, [A]: [a.lesson.two] }, lessons),
			{
				name: 'it moves to a deleted course',
				apply: write('UPDATE app_lessons SET course_id = $2 WHERE id = $1', a.lesson.one, a.course.deleted),
				visible: { ...lessons, [A]: [a.lesson.two] },
			},
			{
				name: 'it moves back',
				apply: write('UPDATE app_lessons SET course_id = $2 WHERE id = $1', a.lesson.one, a.course.one),
				visible: lessons,
			},
		],
	},
	{
		entity: 'lesson_note',
		scope: project.scopes.lesson_notes!,
		list: list('LessonNoteRepository'),
		callers: CALLERS,
		seed,
		rows: own(({ note }) => ({
			[note.one]: [],
			[note.two]: [],
			[note.ofDeletedCourse]: ['ownerScope.ownerScope.softDelete'],
			[note.ofDeletedLesson]: ['ownerScope.softDelete'],
		})),
		changes: [
			...goneAndBack('its lesson', 'app_lessons', a.lesson.one, { ...notes, [A]: [a.note.two] }, notes),
			...goneAndBack("its lesson's course", 'app_courses', b.course.two, { ...notes, [B]: [b.note.one] }, notes),
		],
	},
	{
		entity: 'workshop',
		scope: project.scopes.workshops!,
		list: list('WorkshopRepository'),
		callers: CALLERS,
		seed,
		rows: own(({ gathering }) => ({ [gathering.one]: [], [gathering.two]: [], [gathering.deleted]: ['baseScope.softDelete'] })),
		changes: goneAndBack('its base row', 'app_gatherings', a.gathering.one, { ...workshops, [A]: [a.gathering.two] }, workshops),
	},
	{
		entity: 'quiz',
		scope: project.scopes.quizzes!,
		list: list('QuizRepository'),
		callers: CALLERS,
		seed,
		rows: own(({ exercise }) => ({
			[exercise.one]: [],
			[exercise.two]: [],
			[exercise.ofDeleted]: ['baseScope.ownerScope.softDelete'],
			[exercise.deleted]: ['baseScope.softDelete'],
		})),
		changes: [
			...goneAndBack('its base row', 'app_exercises', a.exercise.one, { ...quizzes, [A]: [a.exercise.two] }, quizzes),
			...goneAndBack("its base row's course", 'app_courses', a.course.two, { ...quizzes, [A]: [a.exercise.one] }, quizzes),
		],
	},
	{
		// Nothing pins the tenants of its ends to each other, so there are two that join a row of each tenant. Nobody reads them.
		entity: 'course_student',
		scope: project.scopes.courseStudents!,
		list: list('CourseStudentRepository'),
		callers: CALLERS,
		seed,
		rows: {
			[link(a.course.one, a.student)]: { [A]: 'visible', [B]: ['ends.courseId.tenantScoped', 'ends.studentId.tenantScoped'] },
			[link(a.course.two, a.student)]: { [A]: 'visible', [B]: ['ends.courseId.tenantScoped', 'ends.studentId.tenantScoped'] },
			[link(a.course.deleted, a.student)]: {
				[A]: ['ends.courseId.softDelete'],
				[B]: ['ends.courseId.softDelete', 'ends.courseId.tenantScoped', 'ends.studentId.tenantScoped'],
			},
			[link(b.course.one, b.student)]: { [B]: 'visible', [A]: ['ends.courseId.tenantScoped', 'ends.studentId.tenantScoped'] },
			[link(b.course.two, b.student)]: { [B]: 'visible', [A]: ['ends.courseId.tenantScoped', 'ends.studentId.tenantScoped'] },
			[link(b.course.deleted, b.student)]: {
				[B]: ['ends.courseId.softDelete'],
				[A]: ['ends.courseId.softDelete', 'ends.courseId.tenantScoped', 'ends.studentId.tenantScoped'],
			},
			[link(a.course.one, b.student)]: { [A]: ['ends.studentId.tenantScoped'], [B]: ['ends.courseId.tenantScoped'] },
			[link(b.course.one, a.student)]: { [A]: ['ends.courseId.tenantScoped'], [B]: ['ends.studentId.tenantScoped'] },
		},
		changes: [
			...goneAndBack('its course', 'app_courses', a.course.one, { ...links, [A]: [link(a.course.two, a.student)] }, links),
			{
				name: "tenant A's student moves to tenant B",
				apply: write('UPDATE app_students SET workspace_id = $2 WHERE id = $1', a.student, TENANT_B),
				visible: { [A]: [], [B]: [...links[B]!, link(b.course.one, a.student)] },
			},
			{
				name: 'the student moves back',
				apply: write('UPDATE app_students SET workspace_id = $2 WHERE id = $1', a.student, TENANT_A),
				visible: links,
			},
		],
	},
];

/** One statement per table, the rows of both tenants. */
const seedSql = (): string => `BEGIN; ${([[a, TENANT_A], [b, TENANT_B]] as const)
	.flatMap(([{ course, lesson, note, gathering, exercise, student }, tenant]) => {
		const insert = (table: string, columns: string, rows: readonly string[]) =>
			`INSERT INTO app_${table} (id, workspace_id, ${columns}) VALUES ${rows.join(', ')}`;
		const row = (rowId: string, ...rest: string[]) => `('${rowId}', '${tenant}', ${rest.join(', ')})`;
		const of = (rowId: string) => `'${rowId}'`;
		return [
			insert('courses', 'name, deleted_at', [row(course.one, "'one'", 'NULL'), row(course.two, "'two'", 'NULL'), row(course.deleted, "'gone'", 'now()')]),
			insert('lessons', 'name, course_id, deleted_at', [
				row(lesson.one, "'one'", of(course.one), 'NULL'),
				row(lesson.two, "'two'", of(course.two), 'NULL'),
				row(lesson.ofDeleted, "'three'", of(course.deleted), 'NULL'),
				row(lesson.deleted, "'gone'", of(course.one), 'now()'),
			]),
			insert('lesson_notes', 'body, lesson_id', [
				row(note.one, "'one'", of(lesson.one)),
				row(note.two, "'two'", of(lesson.two)),
				row(note.ofDeletedCourse, "'three'", of(lesson.ofDeleted)),
				row(note.ofDeletedLesson, "'four'", of(lesson.deleted)),
			]),
			insert('gatherings', 'kind, name, deleted_at', [
				row(gathering.one, "'workshop'", "'one'", 'NULL'),
				row(gathering.two, "'workshop'", "'two'", 'NULL'),
				row(gathering.deleted, "'workshop'", "'gone'", 'now()'),
			]),
			insert('workshops', 'seats', Object.values(gathering).map((rowId) => row(rowId, '10'))),
			insert('exercises', 'kind, name, course_id, deleted_at', [
				row(exercise.one, "'quiz'", "'one'", of(course.one), 'NULL'),
				row(exercise.two, "'quiz'", "'two'", of(course.two), 'NULL'),
				row(exercise.ofDeleted, "'quiz'", "'three'", of(course.deleted), 'NULL'),
				row(exercise.deleted, "'quiz'", "'gone'", of(course.one), 'now()'),
			]),
			insert('quizzes', 'questions', Object.values(exercise).map((rowId) => row(rowId, '5'))),
			insert('students', 'name', [row(student, "'one'")]),
			`INSERT INTO app_course_students (student_id, course_id) VALUES ${Object.values(course).map((rowId) => `('${student}', '${rowId}')`).join(', ')}`,
		];
	})
	.concat(`INSERT INTO app_course_students (course_id, student_id) VALUES ('${a.course.one}', '${b.student}'), ('${b.course.one}', '${a.student}')`)
	.join('; ')}; COMMIT`;

it('the cases hold the tests of a followed row that the other suite leaves to them', () => {
	const followed = new Set(CASES.flatMap((c) => testsOf(c.scope)).filter((test) => test.includes('.')));
	expect([...followed].sort()).toEqual(FOLLOWED_TESTS);
});

for (const c of CASES) holdCase(c, () => world);
