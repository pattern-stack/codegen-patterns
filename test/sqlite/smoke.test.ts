/**
 * TGT-2b smoke: a `target: { database: sqlite, orm: drizzle }` project, end to end, over the whole baseline fixture
 * set (tenant-scoped entities and the joined-table family included).
 *
 * 1. `entity new --all` through the real CLI writes the storage layer — a `sqliteTable` module and an `<entity>.sql`
 *    per entity, the schema barrel — and nothing of the Nest layers, saying so.
 * 2. `tsc` over the emitted tree: no diagnostic located in the project (`_consumer-errors.ts`, by location only).
 * 3. Every emitted `.sql` applies to `bun:sqlite` with foreign keys on, and applies again.
 * 4. Through `drizzle-orm/sqlite-proxy` over a positional handle (crew's `SqlHandle` shape), using the GENERATED
 *    table modules: every table selects every declared column (the module and the applied DDL agree on names), and a
 *    row round-trips through one table.
 */

import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bunSQLiteCodecs } from 'drizzle-orm/bun-sqlite';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import { consumerErrors } from '../smoke/_consumer-errors';

const REPO = resolve(import.meta.dir, '../..');
// Inside the repo so the emitted modules resolve drizzle-orm from its node_modules.
const PROJECT = join(REPO, 'node_modules/.cache', `sqlite-smoke-${process.pid}`);
afterAll(() => rmSync(PROJECT, { recursive: true, force: true }));

mkdirSync(PROJECT, { recursive: true });
// Custom fields need Postgres (FIELDS-1; `custom-field-tables-refusal.test.ts` holds the refusal), so a SQLite project
// can't have the two entities that define them, and its `customer`, which others refer to, has none.
const NEEDS_POSTGRES = ['field_definition.yaml', 'field_option.yaml'];
cpSync(join(REPO, 'test/fixtures/entities'), join(PROJECT, 'entities'), { recursive: true });
for (const file of NEEDS_POSTGRES) rmSync(join(PROJECT, 'entities', file));
const customer = join(PROJECT, 'entities/customer.yaml');
writeFileSync(customer, readFileSync(customer, 'utf-8').replace(/^custom_fields:\n(?: .*\n?)*/m, ''));
writeFileSync(
	join(PROJECT, 'codegen.config.yaml'),
	'runtime: vendored\ntarget:\n  database: sqlite\n  orm: drizzle\npaths:\n  backend_src: src\n  entities: entities\n',
);
const gen = spawnSync('bun', [join(REPO, 'src/cli/index.ts'), 'entity', 'new', '--all', '--cwd', PROJECT], {
	cwd: REPO,
	encoding: 'utf-8',
});

const walk = (dir: string): string[] =>
	existsSync(dir)
		? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
		: [];
const emitted = walk(join(PROJECT, 'src'));
const entityNames = readdirSync(join(PROJECT, 'entities')).filter((f) => f.endsWith('.yaml'));

describe('a SQLite project, generated', () => {
	it('entity new --all succeeds and says what it skipped', () => {
		expect(gen.status).toBe(0);
		expect(gen.stdout).toContain('target sqlite: storage layer only');
		expect(gen.stdout).toContain('they come with wiring: pattern-stack (G7)');
	});

	it('the dry run predicts the same: the storage layer only, exit 0', () => {
		const dry = spawnSync('bun', [join(REPO, 'src/cli/index.ts'), 'entity', 'new', '--all', '--dry-run', '--cwd', PROJECT], {
			cwd: REPO,
			encoding: 'utf-8',
		});
		expect(dry.status).toBe(0);
		expect(dry.stdout).toContain('[dry run] target sqlite: storage layer only');
	});

	it('junction new refuses a storage-only target by name', () => {
		const r = spawnSync('bun', [join(REPO, 'src/cli/index.ts'), 'junction', 'new', '--all', '--cwd', PROJECT], {
			cwd: REPO,
			encoding: 'utf-8',
		});
		expect(r.status).toBe(1);
		expect(`${r.stdout}${r.stderr}`).toContain('junction new: target sqlite emits the storage layer only');
		expect(existsSync(join(PROJECT, 'src/generated/modules.ts'))).toBe(false);
	});

	it('writes the storage layer — a table module and a .sql per entity, the schema barrel — and no Nest layer', () => {
		const modules = emitted.filter((f) => f.endsWith('.entity.ts'));
		const sql = emitted.filter((f) => f.endsWith('.sql'));
		expect(modules.length).toBe(entityNames.length);
		expect(sql.length).toBe(entityNames.length);
		expect(existsSync(join(PROJECT, 'src/generated/schema.ts'))).toBe(true);
		const nest = emitted.filter((f) => /\.(repository|service|controller|module|dto|use-case|enums)\.ts$/.test(f));
		expect(nest).toEqual([]);
		for (const m of modules) expect(readFileSync(m, 'utf-8')).toContain("from 'drizzle-orm/sqlite-core'");
	});

	it('typechecks', () => {
		writeFileSync(
			join(PROJECT, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', skipLibCheck: true, noEmit: true, lib: ['ES2022', 'DOM'] },
				include: ['src/**/*.ts'],
			}),
		);
		const tsc = spawnSync(join(REPO, 'node_modules/.bin/tsc'), ['-p', 'tsconfig.json'], { cwd: PROJECT, encoding: 'utf-8' });
		// tsc must have run (a missing binary prints no diagnostic) and found nothing in the project.
		expect(tsc.error).toBeUndefined();
		expect(tsc.status).toBe(0);
		expect(consumerErrors(`${tsc.stdout}${tsc.stderr}`)).toEqual([]);
	});

	const ddl = emitted.filter((f) => f.endsWith('.sql')).map((f) => readFileSync(f, 'utf-8')).join('\n');

	it('every .sql applies with foreign keys on, and applies again', () => {
		const db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		db.exec(ddl);
		db.exec(ddl);
		expect(db.query("SELECT count(*) FROM sqlite_master WHERE type = 'table'").values()[0]![0]).toBe(entityNames.length);
	});

	it('a decimal takes a number as text, and refuses what is none (NUM-1)', () => {
		const db = new Database(':memory:');
		db.exec(ddl);
		let n = 0;
		const put = (amount: string | null) =>
			db
				.query("INSERT INTO deals (id, name, stage, owner_id, account_id, amount) VALUES (?, 'n', 'proposal', 'o', 'a', ?)")
				.run(`d${(n += 1)}`, amount);
		for (const amount of ['12.50', '-1e-7', '12345678901234567890.12', null]) put(amount);
		for (const amount of ['NaN', 'Infinity', '-Infinity', 'abc', '12,50', '0x10', '']) {
			expect(() => put(amount), `'${amount}'`).toThrow(/CHECK constraint failed: deals_amount_range_check/);
		}
	});

	it('the generated modules read and write the applied schema through sqlite-proxy', async () => {
		const raw = new Database(':memory:');
		raw.exec(ddl);
		const values = async (q: string, params: unknown[]) => raw.query(q).values(...(params as never[]));
		const db = drizzle(
			{
				run: async (q, params) => raw.query(q).run(...(params as never[])),
				all: values,
				get: async (q: string, params: unknown[]) => (await values(q, params))[0],
			},
			{ codecs: bunSQLiteCodecs },
		);
		const schema = (await import(join(PROJECT, 'src/generated/schema.ts'))) as Record<string, unknown>;
		const tables = Object.entries(schema).filter(([, v]) => v && typeof v === 'object' && Symbol.for('drizzle:IsDrizzleTable') in (v as object));
		expect(tables.length).toBe(entityNames.length);
		// Every declared column, every table: a name the module declares and the DDL lacks fails here.
		for (const [, table] of tables) expect(await db.select().from(table as never).all()).toEqual([]);
		// A row through one table: the app-made id, a TEXT ISO default, the shape the module types.
		const { tenants } = schema as { tenants: never };
		const [row] = await db.insert(tenants).values({ name: 'acme' } as never).returning();
		expect((row as { id: string }).id).toMatch(/^[0-9a-f-]{36}$/);
		expect(await db.select().from(tenants).all()).toEqual([row]);
	});

	// DATE-1: SQLite keeps a day as TEXT and takes anything into it, so the table has to say what a day is.
	it('SQLite refuses what is not a day', () => {
		const db = new Database(':memory:');
		db.exec(ddl);
		const put = (closeDate: unknown) =>
			db.run('INSERT INTO deals (id, owner_id, account_id, name, stage, close_date) VALUES (?, ?, ?, ?, ?, ?)', [crypto.randomUUID(), 'o', 'a', 'n', 'proposal', closeDate as string]);
		for (const day of ['2027-03-12', '2028-02-29', null]) expect(() => put(day)).not.toThrow();
		for (const not of ['soon', '', '2027-02-30', '2027-13-01', '2027-3-12', '03/04/2027', '2027-03-12T00:00:00Z', 20270312]) {
			expect(() => put(not), String(not)).toThrow('deals_close_date_date');
		}
		// SQLite refuses the word `now` in its own words: a CHECK may not ask the clock.
		expect(() => put('now')).toThrow('non-deterministic');
	});
});
