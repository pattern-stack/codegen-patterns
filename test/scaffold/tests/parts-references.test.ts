/**
 * P8 — two parts of one owner that refer to each other, on the database generated code makes.
 *
 * `order` has `order_line` and `shipment`, and a shipment has `shipment_line`, which names an order line. The line is one
 * step further down than what it names. With `on_delete: cascade` the order's delete goes through, whatever order the keys
 * were created in. With `restrict`, which generation refuses, the same database refuses it, or not, by that order.
 *
 * A `task_dependency` is part of a `task` and names another one: `restrict` is what the author means there, and generation
 * takes it. A task is deleted with its dependencies; a task another one depends on is not.
 *
 * Two families get through a rule that counts a base row too high, or leaves out too much for "another row of the owner's
 * kind": they run through the generated repository's `delete`, which takes base rows in its own statement. So does an order
 * with `soft_delete` that its account's delete takes for real. Three more families always delete, and generation takes them
 * with `restrict`.
 *
 * A project of its own, generated here by the real CLI, in a database of its own on the scaffold's Postgres.
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from 'pg';
import { grantEverything } from '../../_grant-everything';
import { scaffoldDatabaseUrl } from '../harness-env';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const REPO = resolve(import.meta.dir, '../../..');
/** Inside the repo, where the emitted imports resolve. */
const SCRATCH = join(REPO, 'test/tmp');
const DATABASE = `parts_references_${process.pid}`;
const ID = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const THIRD = '00000000-0000-4000-8000-000000000003';

const entity = (name: string, relationships = '', plural = `${name}s`) =>
	`entity: { name: ${name}, plural: ${plural} }\nfields:\n  title: { type: string }\n${relationships && `relationships:\n${relationships}`}`;
const partOf = (owner: string) => `  ${owner}: { type: part_of, target: ${owner}, foreign_key: ${owner}_id, inverse: parts_of_${owner} }\n`;

/** A project of these entities, ready to generate. */
function project(files: Record<string, string>): string {
	mkdirSync(SCRATCH, { recursive: true });
	const dir = mkdtempSync(join(SCRATCH, 'parts-refs-'));
	mkdirSync(join(dir, 'entities'));
	writeFileSync(join(dir, 'codegen.config.yaml'), 'runtime: vendored\npaths:\n  backend_src: src\n  entities: entities\ngenerate:\n  frontend: false\n');
	for (const [name, yaml] of Object.entries(files)) writeFileSync(join(dir, 'entities', `${name}.yaml`), yaml);
	grantEverything(dir);
	return dir;
}

/** The four entities; `onDelete` is what `shipment_line` writes on its reference to the order line. */
const orders = (onDelete: string) => ({
	order: entity('order'),
	order_line: entity('order_line', partOf('order')),
	shipment: entity('shipment', partOf('order').replace('parts_of_order', 'shipments')),
	shipment_line: entity(
		'shipment_line',
		`${partOf('shipment')}  order_line: { type: belongs_to, target: order_line, foreign_key: order_line_id${onDelete} }\n`,
	),
});

const tasks = () => ({
	task: entity('task'),
	task_dependency: entity(
		'task_dependency',
		`${partOf('task')}  depends_on: { type: belongs_to, target: task, foreign_key: depends_on_id }\n`,
		'task_dependencies',
	),
});

const generate = (dir: string) => spawnSync('bun', [join(REPO, 'src/cli/index.ts'), 'entity', 'new', '--all', '--cwd', dir], { cwd: REPO, encoding: 'utf-8' });

let admin: Client;
let db: Client;
const databases: string[] = [];
const clients: Client[] = [];
const dirs: string[] = [];

/** A shelf of rolls and boxes. An item is filed in a box; a photo is in a roll too; a scan names the roll it came from. */
const shelves = (onDelete: string) => ({
	shelf: entity('shelf', '', 'shelves'),
	roll: entity('roll', partOf('shelf').replace('parts_of_shelf', 'rolls')),
	box: entity('box', partOf('shelf').replace('parts_of_shelf', 'boxes'), 'boxes'),
	item: family('item', 'photo, scan', partOf('box').replace('parts_of_box', 'items')),
	photo: child('photo', partOf('roll').replace('parts_of_roll', 'photos')),
	scan: child('scan', `  source_roll: { type: belongs_to, target: roll, foreign_key: source_roll_id${onDelete} }\n`),
});

/** An album takes its photos, and each photo its marks; a mark names another photo. */
const albums = (onDelete: string) => ({
	item: family('item', 'album, photo'),
	album: child('album'),
	photo: child('photo', partOf('album').replace('parts_of_album', 'photos')),
	mark: entity('mark', `${partOf('photo').replace('parts_of_photo', 'marks')}  same_as: { type: belongs_to, target: photo, foreign_key: same_as_id${onDelete} }\n`),
});

const family = (name: string, kinds: string, relationships = '') =>
	`entity: { name: ${name}, plural: ${name}s }\ndiscriminator: kind\nfields:\n  kind: { type: enum, choices: [${kinds}], required: true }\n${relationships && `relationships:\n${relationships}`}`;
const child = (name: string, relationships = '') =>
	`entity: { name: ${name}, plural: ${name}s }\ninherits: item\nfields:\n  title: { type: string }\n${relationships && `relationships:\n${relationships}`}`;

/** An account takes its orders for real, though an order's own delete only marks it. */
const accounts = (onDelete: string) => ({
	account: entity('account'),
	order: `${entity('order', '  account: { type: belongs_to, target: account, foreign_key: account_id, on_delete: cascade }\n')}behaviors: [soft_delete]\n`,
	order_line: entity('order_line', partOf('order')),
	shipment: entity('shipment', partOf('order').replace('parts_of_order', 'shipments')),
	shipment_line: entity(
		'shipment_line',
		`${partOf('shipment')}  order_line: { type: belongs_to, target: order_line, foreign_key: order_line_id${onDelete} }\n`,
	),
	serial: entity('serial', `${partOf('shipment_line')}  of_line: { type: belongs_to, target: order_line, foreign_key: of_line_id${onDelete} }\n`),
});

/** A page is part of an album and has a photo of it on its cover. */
const covers = (onDelete: string) => ({
	item: family('item', 'album, photo'),
	album: child('album'),
	photo: child('photo', partOf('album').replace('parts_of_album', 'photos')),
	page: entity('page', `${partOf('album').replace('parts_of_album', 'pages')}  cover: { type: belongs_to, target: photo, foreign_key: cover_id${onDelete} }\n`),
});

/** A scan replaces another; an item is filed in a box, and a photo stands on a shelf too. */
const replacements = (onDelete: string) => ({
	shelf: entity('shelf', '', 'shelves'),
	box: entity('box', partOf('shelf').replace('parts_of_shelf', 'boxes'), 'boxes'),
	item: family('item', 'photo, scan', partOf('box').replace('parts_of_box', 'items')),
	photo: child('photo', partOf('shelf').replace('parts_of_shelf', 'photos')),
	scan: child('scan', `  replaces: { type: belongs_to, target: scan, foreign_key: replaces_id${onDelete || ', on_delete: restrict'}, nullable: true }\n`),
});

/** A page of an album names another album, while the album's delete takes its photos, items too. */
const seeAlso = (onDelete: string) => ({
	item: family('item', 'album, photo'),
	album: child('album'),
	photo: child('photo', partOf('album').replace('parts_of_album', 'photos')),
	page: entity('page', `${partOf('album').replace('parts_of_album', 'pages')}  see_also: { type: belongs_to, target: album, foreign_key: see_also_id${onDelete} }\n`),
});

/** A database of its own on the scaffold's Postgres, for models whose table names another's already has. */
async function database(name: string): Promise<Client> {
	await admin.query(`CREATE DATABASE ${name}`);
	databases.push(name);
	const url = new URL(scaffoldDatabaseUrl());
	url.pathname = `/${name}`;
	const client = new Client({ connectionString: url.toString() });
	await client.connect();
	clients.push(client);
	return client;
}

/** Generates the project and makes its tables. */
async function apply(files: Record<string, string>, on: Client = db): Promise<string> {
	const dir = project(files);
	dirs.push(dir);
	const run = generate(dir);
	if (run.status !== 0) throw new Error(`entity new --all failed:\n${run.stdout}${run.stderr}`);
	const schema = { ...(await import(join(dir, 'src/generated/schema.ts'))) };
	const { generateDrizzleJson, generateMigration } = await import('drizzle-kit/api-postgres');
	for (const statement of await generateMigration(await generateDrizzleJson({}), await generateDrizzleJson(schema))) {
		await on.query(statement);
	}
	return dir;
}

/** The generated repository of `entity` over `client`; a family child's takes its base's. */
async function repository(dir: string, client: Client, entity: string, base?: string) {
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const { relations } = await import(join(dir, 'src/generated/relations.ts'));
	const db = drizzle({ client, relations });
	const load = async (name: string) => {
		const folder = name === 'shelf' ? 'shelves' : `${name}s`;
		const module = await import(join(dir, `src/modules/${folder}/${name}.repository.ts`));
		return module[`${name[0]!.toUpperCase()}${name.slice(1)}Repository`];
	};
	const Repository = await load(entity);
	const baseRepository = base === undefined ? [] : [new (await load(base))(db)];
	return new Repository(db, ...baseRepository) as { delete(id: string): Promise<unknown> };
}

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	admin = new Client({ connectionString: scaffoldDatabaseUrl() });
	await admin.connect();
	db = await database(DATABASE);
	await apply(orders(', on_delete: cascade'));
	await apply(tasks());
}, 120_000);

afterAll(async () => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	if (!SHOULD_RUN_SCAFFOLD) return;
	for (const client of clients) await client.end();
	for (const name of databases) await admin?.query(`DROP DATABASE IF EXISTS ${name}`);
	await admin?.end();
});

/** The one key from `table` to `target`, over `column` where the table has several. */
async function key(table: string, target: string, column = '', on: Client = db): Promise<{ name: string; def: string }> {
	const { rows } = await on.query(
		`SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
		 WHERE contype = 'f' AND conrelid = $1::regclass AND confrelid = $2::regclass AND strpos(pg_get_constraintdef(oid), $3) > 0`,
		[table, target, column],
	);
	expect(rows).toHaveLength(1);
	return rows[0];
}

/** Makes a key again, so that it is the one created last, as a dump and restore may leave any of them. */
async function createLast(table: string, target: string, change: (def: string) => string = (def) => def, on: Client = db, column = ''): Promise<void> {
	const { name, def } = await key(table, target, column, on);
	await on.query(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`);
	await on.query(`ALTER TABLE ${table} ADD CONSTRAINT ${name} ${change(def)}`);
}

/** One order with a line and a shipment of it; then the order is deleted, and all of it is put back as it was. */
async function deleteOrder(): Promise<{ deleted: number; left: number } | { code: string; constraint: string }> {
	await db.query('BEGIN');
	try {
		await db.query(`INSERT INTO orders (id) VALUES ($1)`, [ID]);
		await db.query(`INSERT INTO order_lines (id, order_id) VALUES ($1, $1)`, [ID]);
		await db.query(`INSERT INTO shipments (id, order_id) VALUES ($1, $1)`, [ID]);
		await db.query(`INSERT INTO shipment_lines (id, shipment_id, order_line_id) VALUES ($1, $1, $1)`, [ID]);
		const { rowCount } = await db.query('DELETE FROM orders WHERE id = $1', [ID]);
		const { rows } = await db.query(
			'SELECT (SELECT count(*) FROM order_lines) + (SELECT count(*) FROM shipments) + (SELECT count(*) FROM shipment_lines) AS n',
		);
		return { deleted: rowCount ?? 0, left: Number(rows[0].n) };
	} catch (error) {
		const { code, constraint } = error as { code: string; constraint: string };
		return { code, constraint };
	} finally {
		await db.query('ROLLBACK');
	}
}

d('P8 — parts of one owner that refer to each other', () => {
	test('with cascade the order is deleted, whichever owner key was created last', async () => {
		for (const last of ['order_lines', 'shipments']) {
			await createLast(last, 'orders');
			expect(await deleteOrder()).toEqual({ deleted: 1, left: 0 });
		}
	});

	test('with restrict generation refuses the model', () => {
		const dir = project(orders(''));
		dirs.push(dir);
		const run = generate(dir);
		expect(run.status).not.toBe(0);
		expect(run.stdout + run.stderr).toContain("P8 — 'shipment_line.relationships.order_line': deleting an 'order' deletes both rows");
	}, 60_000);

	test('and it is right to: the same key as restrict refuses the delete, by the order the keys were created in', async () => {
		await createLast('shipment_lines', 'order_lines', (def) => def.replace('ON DELETE CASCADE', 'ON DELETE RESTRICT'));
		const { name, def } = await key('shipment_lines', 'order_lines');
		expect(def).toContain('ON DELETE RESTRICT');

		await createLast('order_lines', 'orders');
		expect(await deleteOrder()).toEqual({ deleted: 1, left: 0 });

		await createLast('shipments', 'orders');
		expect(await deleteOrder()).toEqual({ code: expect.stringMatching(/^23(503|001)$/), constraint: name });
	});
});

/** Two tasks, the first depending on the second; one of them is deleted, and all of it is put back as it was. */
async function deleteTask(id: string): Promise<{ deleted: number; left: number } | { code: string; constraint: string }> {
	await db.query('BEGIN');
	try {
		await db.query(`INSERT INTO tasks (id) VALUES ($1), ($2)`, [ID, OTHER]);
		await db.query(`INSERT INTO task_dependencies (id, task_id, depends_on_id) VALUES ($1, $1, $2)`, [ID, OTHER]);
		const { rowCount } = await db.query('DELETE FROM tasks WHERE id = $1', [id]);
		const { rows } = await db.query('SELECT count(*) AS n FROM task_dependencies');
		return { deleted: rowCount ?? 0, left: Number(rows[0].n) };
	} catch (error) {
		const { code, constraint } = error as { code: string; constraint: string };
		return { code, constraint };
	} finally {
		await db.query('ROLLBACK');
	}
}

d("P8 — a part that refers to another row of its owner's kind", () => {
	test('the task that depends is deleted, and its dependency with it', async () => {
		expect(await deleteTask(ID)).toEqual({ deleted: 1, left: 0 });
	});

	test('the task depended on is not', async () => {
		const { name, def } = await key('task_dependencies', 'tasks', '(depends_on_id)');
		expect(def).toContain('ON DELETE RESTRICT');
		expect(await deleteTask(OTHER)).toEqual({ code: expect.stringMatching(/^23(503|001)$/), constraint: name });
	});
});

/** Runs `run` with `setup`'s rows there, and empties the tables again. */
async function withRows<T>(client: Client, tables: string, setup: string[], run: () => Promise<T>): Promise<T> {
	for (const statement of setup) await client.query(statement);
	try {
		return await run();
	} finally {
		await client.query(`TRUNCATE ${tables} CASCADE`);
	}
}

/** `ok`, `nothing` where no row was deleted, or the constraint the database refused the delete by. */
async function outcome(run: () => Promise<unknown>): Promise<string> {
	try {
		return (await run()) === null ? 'nothing' : 'ok';
	} catch (error) {
		type Refusal = { code?: string; constraint?: string; cause?: Refusal };
		let found = error as Refusal;
		while (found.code === undefined && found.cause) found = found.cause;
		if (!/^23(503|001)$/.test(found.code ?? '')) throw error;
		return found.constraint!;
	}
}

interface FamilyModel {
	files: (onDelete: string) => Record<string, string>;
	refusal: string;
	/** The reference's table, what it names, and its column. */
	holder: [string, string, string];
	owner: { entity: string; base?: string };
	tables: string;
	rows: string[];
	/** Each makes one owner key again, last. */
	owners: Array<[string, string, string?]>;
}

const MODELS: Array<[string, FamilyModel]> = [
	[
		'a base that is a part, with a kind that has an owner of its own',
		{
			files: shelves,
			refusal: "P8 — 'scan.relationships.source_roll': deleting a 'shelf' deletes both rows",
			holder: ['scans', 'rolls', '(source_roll_id)'],
			owner: { entity: 'shelf' },
			tables: 'shelves, rolls, boxes, items, photos, scans',
			rows: [
				`INSERT INTO shelves (id) VALUES ('${ID}')`,
				`INSERT INTO rolls (id, shelf_id) VALUES ('${ID}', '${ID}')`,
				`INSERT INTO boxes (id, shelf_id) VALUES ('${ID}', '${ID}')`,
				`INSERT INTO items (id, kind, box_id) VALUES ('${ID}', 'photo', '${ID}'), ('${OTHER}', 'scan', '${ID}')`,
				`INSERT INTO photos (id, roll_id) VALUES ('${ID}', '${ID}')`,
				`INSERT INTO scans (id, source_roll_id) VALUES ('${OTHER}', '${ID}')`,
			],
			owners: [
				['rolls', 'shelves'],
				['boxes', 'shelves'],
				['items', 'boxes'],
				['photos', 'rolls'],
			],
		},
	],
	[
		"an album's delete, which takes other photos than the one a mark is part of",
		{
			files: albums,
			refusal: "P8 — 'mark.relationships.same_as': deleting an 'album' deletes both rows",
			holder: ['marks', 'photos', '(same_as_id)'],
			owner: { entity: 'album', base: 'item' },
			tables: 'items, albums, photos, marks',
			rows: [
				`INSERT INTO items (id, kind) VALUES ('${ID}', 'album'), ('${OTHER}', 'photo'), ('${THIRD}', 'photo')`,
				`INSERT INTO albums (id) VALUES ('${ID}')`,
				`INSERT INTO photos (id, album_id) VALUES ('${OTHER}', '${ID}'), ('${THIRD}', '${ID}')`,
				`INSERT INTO marks (id, photo_id, same_as_id) VALUES ('${ID}', '${OTHER}', '${THIRD}'), ('${OTHER}', '${THIRD}', '${OTHER}')`,
			],
			owners: [['photos', 'albums'], ['marks', 'photos', '(photo_id)']],
		},
	],
	[
		'an order with soft_delete that the delete of its account takes for real',
		{
			files: accounts,
			refusal: "P8 — 'serial.relationships.of_line': deleting an 'order' deletes both rows",
			holder: ['serials', 'order_lines', '(of_line_id)'],
			owner: { entity: 'account' },
			tables: 'accounts, orders, order_lines, shipments, shipment_lines, serials',
			rows: [
				`INSERT INTO accounts (id) VALUES ('${ID}')`,
				`INSERT INTO orders (id, account_id) VALUES ('${ID}', '${ID}')`,
				`INSERT INTO order_lines (id, order_id) VALUES ('${ID}', '${ID}')`,
				`INSERT INTO shipments (id, order_id) VALUES ('${ID}', '${ID}')`,
				`INSERT INTO shipment_lines (id, shipment_id, order_line_id) VALUES ('${ID}', '${ID}', '${ID}')`,
				`INSERT INTO serials (id, shipment_line_id, of_line_id) VALUES ('${ID}', '${ID}', '${ID}')`,
			],
			owners: [
				['orders', 'accounts'],
				['order_lines', 'orders'],
				['shipments', 'orders'],
				['shipment_lines', 'shipments'],
				['serials', 'shipment_lines'],
			],
		},
	],
];

/** Models that always delete: generation takes them with the reference holding. */
const ACCEPTED: Array<[string, Omit<FamilyModel, 'refusal' | 'holder'> & { holder: [string, string, string] }]> = [
	[
		'a part of an album names a photo of it',
		{
			files: covers,
			holder: ['pages', 'photos', '(cover_id)'],
			owner: { entity: 'album', base: 'item' },
			tables: 'items, albums, photos, pages',
			rows: [
				`INSERT INTO items (id, kind) VALUES ('${ID}', 'album'), ('${OTHER}', 'photo')`,
				`INSERT INTO albums (id) VALUES ('${ID}')`,
				`INSERT INTO photos (id, album_id) VALUES ('${OTHER}', '${ID}')`,
				`INSERT INTO pages (id, album_id, cover_id) VALUES ('${ID}', '${ID}', '${OTHER}')`,
			],
			owners: [
				['photos', 'albums'],
				['pages', 'albums'],
			],
		},
	],
	[
		'a kind that names its own kind, beside another kind with an owner of its own',
		{
			files: replacements,
			holder: ['scans', 'scans', '(replaces_id)'],
			owner: { entity: 'shelf' },
			tables: 'shelves, boxes, items, photos, scans',
			rows: [
				`INSERT INTO shelves (id) VALUES ('${ID}')`,
				`INSERT INTO boxes (id, shelf_id) VALUES ('${ID}', '${ID}')`,
				`INSERT INTO items (id, kind, box_id) VALUES ('${ID}', 'photo', '${ID}'), ('${OTHER}', 'scan', '${ID}'), ('${THIRD}', 'scan', '${ID}')`,
				`INSERT INTO photos (id, shelf_id) VALUES ('${ID}', '${ID}')`,
				`INSERT INTO scans (id, replaces_id) VALUES ('${OTHER}', NULL), ('${THIRD}', '${OTHER}')`,
			],
			owners: [
				['boxes', 'shelves'],
				['items', 'boxes'],
				['photos', 'shelves'],
			],
		},
	],
	[
		'a part of an album names an album, whose delete takes its photos',
		{
			files: seeAlso,
			holder: ['pages', 'albums', '(see_also_id)'],
			owner: { entity: 'album', base: 'item' },
			tables: 'items, albums, photos, pages',
			rows: [
				`INSERT INTO items (id, kind) VALUES ('${ID}', 'album'), ('${OTHER}', 'photo'), ('${THIRD}', 'album')`,
				`INSERT INTO albums (id) VALUES ('${ID}'), ('${THIRD}')`,
				`INSERT INTO photos (id, album_id) VALUES ('${OTHER}', '${ID}')`,
				`INSERT INTO pages (id, album_id, see_also_id) VALUES ('${ID}', '${ID}', '${THIRD}')`,
			],
			owners: [
				['photos', 'albums'],
				['pages', 'albums', '(album_id)'],
			],
		},
	],
];

d('P8 — families that always delete', () => {
	for (const [index, [title, model]] of ACCEPTED.entries()) {
		test(title, async () => {
			const client = await database(`${DATABASE}_taken_${index}`);
			const dir = await apply(model.files(''), client);
			const owner = await repository(dir, client, model.owner.entity, model.owner.base);
			const remove = () => withRows(client, model.tables, model.rows, () => outcome(() => owner.delete(ID)));
			const [holder, named, over] = model.holder;
			expect((await key(holder, named, over, client)).def).not.toMatch(/ON DELETE (CASCADE|SET NULL)/);
			// Each owner key made last in turn, then the reference's own.
			for (const [table, target, column] of [...model.owners, model.holder]) {
				await createLast(table, target, undefined, client, column);
				expect(await remove()).toBe('ok');
			}
		}, 120_000);
	}
});

d('P8 — through the generated repository', () => {
	for (const [index, [title, model]] of MODELS.entries()) {
		test(title, async () => {
			const refused = project(model.files(''));
			dirs.push(refused);
			const run = generate(refused);
			expect(run.status).not.toBe(0);
			expect(run.stdout + run.stderr).toContain(model.refusal);

			const client = await database(`${DATABASE}_${index}`);
			// Generated with `set_null`, which the delete's walk doesn't follow, as it doesn't a `restrict` key.
			const dir = await apply(model.files(', on_delete: set_null, nullable: true'), client);
			const owner = await repository(dir, client, model.owner.entity, model.owner.base);
			const remove = () => withRows(client, model.tables, model.rows, () => outcome(() => owner.delete(ID)));
			// Every owner key made last in turn: with the reference emptying itself the delete always goes through.
			const orders = async () => {
				const seen: string[] = [];
				for (const [table, target, column] of model.owners) {
					await createLast(table, target, undefined, client, column);
					seen.push(await remove());
				}
				return seen;
			};
			expect(await orders()).toEqual(model.owners.map(() => 'ok'));

			const [table, target, column] = model.holder;
			await createLast(table, target, (def) => def.replace('ON DELETE SET NULL', 'ON DELETE RESTRICT'), client, column);
			const { name, def } = await key(table, target, column, client);
			expect(def).toContain('ON DELETE RESTRICT');
			expect(await orders()).toContain(name);
		}, 120_000);
	}
});

d('P8 — the relationship a key under fields: is told to write', () => {
	for (const [title, extra] of [
		['is given the target\'s name', ''],
		['is given <target>_ref where that is taken too', '  order_line: { type: string }\n'],
	] as const) {
		test(title, async () => {
			const files = (relationship = '') => ({
				...orders(', on_delete: cascade'),
				shipment_line: entity('shipment_line', `${partOf('shipment')}${relationship}`).replace(
					'fields:\n',
					`fields:\n  source: { type: uuid, foreign_key: order_lines.id, required: true }\n${extra}`,
				),
			});
			const refused = project(files());
			dirs.push(refused);
			const first = generate(refused);
			const line = /Write '(\w+: \{ type: belongs_to[^}]*\})'/.exec(first.stdout + first.stderr)?.[1];
			expect(line).toStartWith(extra ? 'order_line_ref:' : 'order_line:');

			const dir = project(files(`  ${line}\n`));
			dirs.push(dir);
			const run = generate(dir);
			if (run.status !== 0) throw new Error(`entity new --all failed:\n${run.stdout}${run.stderr}`);
			// Drizzle refuses a relation with a column's name when the manifest is loaded.
			expect(await import(join(dir, 'src/generated/relations.ts'))).toHaveProperty('relations');
		}, 60_000);
	}
});
