/**
 * Migrations see every table (SCHEMA-1, #348): a project made with the real CLI, `project init`'s files unedited, and
 * the repo's own `drizzle-kit generate`. What it reads is the SQL a person would apply.
 *
 * Run by `just test-migrations` (it needs `@pattern-stack/jobs`' built tables), which is part of `just test-all`. No
 * database and no Docker: `generate` diffs the schema against the last snapshot.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grantEverything } from '../_grant-everything';

const ROOT = path.resolve(import.meta.dir, '../..');
const CLI = path.join(ROOT, 'src/cli/index.ts');
const TIMEOUT = 240_000;

type Runtime = 'vendored' | 'package';
type Wiring = 'nest' | 'pattern-stack';

const EVENTS = ['domain_events'];
const JOBS = [
	'job_item_results',
	'job_run_calls',
	'job_run_chunks',
	'job_run_events',
	'job_run_items',
	'job_run_steps',
	'job_run_values',
	'job_runs',
];
const BRIDGE = ['bridge_delivery'];
const INTEGRATION = ['integration_run_items', 'integration_runs', 'integration_subscriptions'];
const AUTH = ['auth_oauth_state'];
const CACHE = ['cache_entries'];

const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'migrations-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

/**
 * One `node_modules` for every project: the repo's own packages, and `@pattern-stack/codegen` as an installed package's
 * `./runtime/*` exports give it, over a copy of the in-repo sources (the tarball smoke covers the built form).
 */
beforeAll(() => {
	const modules = path.join(temp, 'node_modules');
	fs.mkdirSync(path.join(modules, '@pattern-stack', 'codegen'), { recursive: true });
	for (const name of fs.readdirSync(path.join(ROOT, 'node_modules'))) {
		if (name === '@pattern-stack' || name.startsWith('.')) continue;
		fs.symlinkSync(path.join(ROOT, 'node_modules', name), path.join(modules, name));
	}
	for (const name of ['jobs', 'wiring']) {
		fs.symlinkSync(path.join(ROOT, 'packages', name), path.join(modules, '@pattern-stack', name));
	}
	const pkg = path.join(modules, '@pattern-stack', 'codegen');
	fs.cpSync(path.join(ROOT, 'runtime'), path.join(pkg, 'runtime'), { recursive: true });
	fs.writeFileSync(
		path.join(pkg, 'package.json'),
		JSON.stringify({ name: '@pattern-stack/codegen', type: 'module', exports: { './runtime/*': './runtime/*.ts' } }),
	);
});

function run(command: string, args: string[], cwd: string): { code: number | null; out: string } {
	const r = spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
	return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

const codegen = (cwd: string, ...args: string[]) => run('bun', [CLI, ...args], cwd);

function ok(result: { code: number | null; out: string }): void {
	if (result.code !== 0) throw new Error(result.out);
}

let made = 0;
/** `project init`, one entity generated once, then each install; nothing else is run or edited. */
function project(runtime: Runtime, wiring: Wiring, installs: string[][]): string {
	const dir = path.join(temp, `app-${++made}`);
	fs.mkdirSync(dir);
	ok(codegen(dir, 'project', 'init', '--yes', '--with-tsconfig', '--runtime', runtime, '--wiring', wiring));
	fs.writeFileSync(
		path.join(dir, 'entities/note.yaml'),
		'entity:\n  name: note\n  plural: notes\n  table: notes\nfields:\n  title: { type: string }\n',
	);
	grantEverything(dir);
	ok(codegen(dir, 'entity', 'new', '--all'));
	for (const install of installs) ok(codegen(dir, 'subsystem', 'install', ...install));
	return dir;
}

/** The SQL `drizzle-kit generate` writes, with the project's own `drizzle.config.ts`. */
function migration(dir: string): string {
	fs.rmSync(path.join(dir, 'drizzle'), { recursive: true, force: true });
	const r = run(path.join(ROOT, 'node_modules/.bin/drizzle-kit'), ['generate'], dir);
	const out = path.join(dir, 'drizzle');
	const written = fs.existsSync(out) ? fs.readdirSync(out).map((f) => path.join(out, f, 'migration.sql')) : [];
	if (r.code !== 0 || written.length !== 1) throw new Error(`drizzle-kit generate (exit ${r.code}): ${r.out}`);
	return fs.readFileSync(written[0]!, 'utf8');
}

const created = (sql: string) => [...sql.matchAll(/CREATE TABLE "(\w+)"/g)].map((m) => m[1]!).sort();
const referenced = (sql: string) => [...new Set([...sql.matchAll(/REFERENCES "(\w+)"/g)].map((m) => m[1]!))].sort();

/** Every table the runtime and the jobs package declare, read from their source. */
function declaredTables(): string[] {
	const names = new Set<string>();
	const walk = (dir: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== '__tests__') walk(file);
			} else if (entry.name.endsWith('.ts')) {
				for (const m of fs.readFileSync(file, 'utf8').matchAll(/\bpgTable\(\s*['"](\w+)['"]/g)) names.add(m[1]!);
			}
		}
	};
	walk(path.join(ROOT, 'runtime/subsystems'));
	walk(path.join(ROOT, 'packages/jobs/src'));
	return [...names].sort();
}

describe("every installed subsystem's tables are in the migration", () => {
	for (const runtime of ['vendored', 'package'] as const) {
		test(`nest, ${runtime}`, () => {
			const dir = project(runtime, 'nest', [['events'], ['jobs'], ['bridge'], ['integration'], ['auth'], ['cache']]);
			const tables = created(migration(dir));
			expect(tables).toEqual(['notes', ...EVENTS, ...JOBS, ...BRIDGE, ...INTEGRATION, ...AUTH, ...CACHE].sort());
			// And the list above is all there is: a table a subsystem gains has to reach the migration.
			expect(tables.filter((t) => t !== 'notes')).toEqual(declaredTables());
		}, TIMEOUT);

		// Guard: this one passes before SCHEMA-1 too (its config listed both barrels).
		test(`pattern-stack, ${runtime}`, () => {
			const dir = project(runtime, 'pattern-stack', [['events'], ['jobs'], ['bridge'], ['integration'], ['auth']]);
			expect(created(migration(dir))).toEqual(['notes', ...EVENTS, ...JOBS, ...BRIDGE, ...INTEGRATION, ...AUTH].sort());
		}, TIMEOUT);
	}
});

describe('events on memory plus the bridge: every referenced table is created', () => {
	for (const runtime of ['vendored', 'package'] as const) {
		test(`nest, ${runtime}`, () => {
			const dir = project(runtime, 'nest', [['events', '--backend', 'memory'], ['bridge']]);
			const sql = migration(dir);
			expect(created(sql)).toContain('bridge_delivery');
			expect(referenced(sql).filter((t) => !created(sql).includes(t))).toEqual([]);
			expect(referenced(sql)).toContain('domain_events');
		}, TIMEOUT);
	}
});

test('a removed subsystem leaves the migration, and the schema still loads', () => {
	const dir = project('vendored', 'nest', [['events'], ['cache']]);
	expect(created(migration(dir))).toEqual(['cache_entries', 'domain_events', 'notes']);
	ok(codegen(dir, 'subsystem', 'remove', 'cache'));
	expect(created(migration(dir))).toEqual(['domain_events', 'notes']);
}, TIMEOUT);

test("events isn't removed while the bridge's tables reference its own", () => {
	const dir = project('vendored', 'nest', [['events'], ['bridge']]);
	const refused = codegen(dir, 'subsystem', 'remove', 'events');
	expect(refused.out).toContain('bridge');
	expect(refused.out).toContain('events');
	expect(refused.code).toBe(1);
	expect(fs.existsSync(path.join(dir, 'src/shared/subsystems/events/events.module.ts'))).toBe(true);
	ok(codegen(dir, 'subsystem', 'remove', 'bridge'));
	ok(codegen(dir, 'subsystem', 'remove', 'events'));
	expect(created(migration(dir))).toEqual(['notes']);
}, TIMEOUT);

// Guard: passes before SCHEMA-1 too. The manifest enumerates its schema module, so a subsystem's table there would be on
// `db.query` with no scope.
test('the relations manifest holds entity tables only', async () => {
	const dir = project('package', 'nest', [['events'], ['jobs']]);
	ok(codegen(dir, 'entity', 'new', '--all'));
	const { relations } = (await import(path.join(dir, 'src/generated/relations.ts'))) as { relations: Record<string, unknown> };
	expect(Object.keys(relations)).toEqual(['notes']);
}, TIMEOUT);
