/**
 * `codegen project database` where there is nothing to compare a database with (DATABASE-1): it vouches for a database, so it
 * must fail, never pass with nothing checked. No database here; what it does with one is `test/scaffold/tests/project-database.test.ts`.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadContext } from '../../cli/shared/context';
import { checkedDatabaseSteps, projectDatabaseSteps, writeDatabaseFiles } from '../../cli/shared/project-database';
import { projectLayout } from '../../cli/shared/project-layout';
import { SCHEMA_BARREL_CONTENT } from '../../cli/shared/barrel-generator';
import { SUBSYSTEM_TABLES } from '../../cli/shared/subsystem-tables';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'codegen-no-model-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A folder with these files; a name that ends in a slash is an empty folder. */
function project(name: string, files: Record<string, string>): string {
	const dir = path.join(root, name);
	mkdirSync(dir);
	for (const [file, content] of Object.entries(files)) {
		mkdirSync(path.join(dir, file.endsWith('/') ? file : path.dirname(file)), { recursive: true });
		if (!file.endsWith('/')) writeFileSync(path.join(dir, file), content);
	}
	return dir;
}

function run(dir: string, ...args: string[]) {
	const r = Bun.spawnSync(['bun', CLI, 'project', 'database', ...args], { cwd: dir, env: { ...process.env, NO_COLOR: '1', DATABASE_URL: '' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
	return { code: r.exitCode, out: `${r.stdout.toString()}${r.stderr.toString()}` };
}

/** Nothing listens there, so a command that gets as far as the database says so. */
const NOWHERE = 'postgres://nobody@127.0.0.1:1/nothing';
const POSTGRES = 'target: { database: postgres, orm: drizzle }\n';
const TAG = 'entity: { name: tag, plural: tags }\nfields:\n  label: { type: string, required: true }\n';

describe('project database with no model to compare with', () => {
	const CASES = [
		{ what: 'no config', dir: () => project('no-config', { 'dist/main.js': '' }), says: 'there is no codegen.config.yaml in ' },
		{ what: 'no entities folder', dir: () => project('no-folder', { 'codegen.config.yaml': POSTGRES }), says: 'there is no folder ' },
		{ what: 'a folder the config names that is not there', dir: () => project('named', { 'codegen.config.yaml': `${POSTGRES}paths: { entities: model }\n`, 'entities/tag.yaml': TAG }), says: '/named/model, where ' },
		{ what: 'a folder with no entity file', dir: () => project('empty', { 'codegen.config.yaml': POSTGRES, 'entities/README.md': '# entities' }), says: 'there are no entity files in ' },
	];
	for (const { what, dir, says } of CASES) {
		it(`${what}: every form fails, says where it looked, and that nothing was checked`, () => {
			const at = dir();
			for (const flag of ['--check', '--apply', '--push']) {
				const { code, out } = run(at, flag);
				expect([flag, code]).toEqual([flag, 1]);
				expect(out).toContain(says);
				expect(out).toContain(at);
				expect(out).toContain('so nothing was checked and nothing was changed');
			}
			const json = JSON.parse(run(at, '--check', '--json').out);
			expect(json).toMatchObject({ command: 'project database', status: 'error', ok: false, error: expect.stringContaining(says) });
		}, 60_000);
	}

	it('a push in a new project, its subsystems\' tables and no entity yet: said what to do, and not that the YAML is elsewhere', () => {
		const dir = project('new', { 'codegen.config.yaml': POSTGRES, 'entities/': '' });
		const pushed = run(dir, '--push').out;
		expect(pushed).toContain('write an entity first, or push with drizzle-kit itself');
		expect(pushed).not.toContain("Run this where the project's YAML is.");
		expect(run(dir, '--check').out).toContain("Run this where the project's YAML is.");
	}, 60_000);

	it('entities and no config are a project, as they are when generating: the database is asked', () => {
		expect(run(project('defaults', { 'entities/tag.yaml': TAG }), '--check', '--database-url', NOWHERE).out).toContain('could not connect to');
	}, 60_000);

	it('an entities path that is a file: a line, not a stack trace', () => {
		const { code, out } = run(project('a-file', { 'codegen.config.yaml': `${POSTGRES}paths: { entities: model.yaml }\n`, 'model.yaml': TAG }), '--check');
		expect(code).toBe(1);
		expect(out).not.toMatch(/\n\s+at /);
	}, 60_000);

	it('a --config that is not there is not replaced by another', () => {
		const dir = project('given', { 'codegen.config.yaml': POSTGRES, 'entities/tag.yaml': TAG });
		const { code, out } = run(dir, '--check', '--config', 'other.yaml');
		expect(code).toBe(1);
		expect(out).toContain(`there is no config at ${path.join(dir, 'other.yaml')}`);
	}, 60_000);
});

describe('project database over YAML that was not generated from', () => {
	const CUSTOMER = 'entity: { name: customer, plural: customers }\ntenant_scoped: true\nfields:\n  name: { type: string, required: true }\n';
	const asks = (dir: string) => run(dir, '--check', '--database-url', NOWHERE);

	it('an edit nobody generated from: stopped before the database is asked, and said how to go on', async () => {
		const dir = project('edited', { 'codegen.config.yaml': `runtime: vendored\n${POSTGRES}`, 'entities/customer.yaml': CUSTOMER });
		const ctx = await loadContext({ cwd: dir, skipDetection: true });
		writeDatabaseFiles(ctx, { generatedDir: projectLayout(dir, ctx.config).generated });
		const current = asks(dir);
		expect([current.code, current.out.includes('could not connect to')]).toEqual([1, true]);

		writeFileSync(path.join(dir, 'entities/order.yaml'), CUSTOMER.replaceAll('customer', 'order'));
		const { code, out } = asks(dir);
		expect(code).toBe(1);
		expect(out).toContain('has changed since this project was last generated');
		expect(out).toContain('Run codegen entity new --all');
		expect(out).not.toContain('could not connect to');

		// `dev up` in a project whose last entity is gone: there is nothing to generate from, so it isn't told to.
		for (const entity of ['customer', 'order']) rmSync(path.join(dir, `entities/${entity}.yaml`));
		expect((await checkedDatabaseSteps(ctx)).steps).toEqual([]);
	}, 60_000);

	it('a pattern file that does not load is named, and the YAML is not blamed for it', () => {
		const dir = project('pattern', { 'codegen.config.yaml': POSTGRES, 'entities/customer.yaml': CUSTOMER, 'src/patterns/audited.pattern.ts': "import 'a-package-that-is-not-installed';\n" });
		const { code, out } = asks(dir);
		expect(code).toBe(1);
		expect(out).toContain('audited.pattern.ts');
		expect(out).toContain('the same files and packages as generating does');
		expect(out).not.toContain('the YAML is not one codegen generates from');
	}, 60_000);
});

describe('project database and the URL that drizzle.config.ts names', () => {
	it('one that throws because nothing is set says so in its own words, and nothing of how it was read', () => {
		const dir = project('no-url', {
			'codegen.config.yaml': POSTGRES, 'entities/tag.yaml': TAG,
			'drizzle.config.ts': "export default { dbCredentials: { get url(): string { throw new Error('DATABASE_URL is not set:\\nset it in .env'); } } };\n",
		});
		const { code, out } = run(dir, '--check');
		expect(code).toBe(1);
		expect(out).toContain('could not read drizzle.config.ts: DATABASE_URL is not set:');
		expect(out).toContain('set it in .env');
		expect(out).not.toMatch(/\n\s+at |Bun v|throw new Error/);
	}, 60_000);
});

describe('project database --push over a drizzle.config.ts that names a table twice', () => {
	it('says which file to take out before drizzle-kit stops at it, in words that name neither', async () => {
		const dir = project('twice', {
			'codegen.config.yaml': `runtime: package\n${POSTGRES}subsystems: { install: [events] }\n`,
			'entities/tag.yaml': TAG,
			'src/generated/schema.ts': SCHEMA_BARREL_CONTENT,
			'drizzle.config.ts': `export default { schema: ['./src/generated/schema.ts', './src/generated/subsystems-schema.ts'], dbCredentials: { url: '${NOWHERE}' } };\n`,
		});
		const ctx = await loadContext({ cwd: dir, skipDetection: true });
		writeDatabaseFiles(ctx, { generatedDir: projectLayout(dir, ctx.config).generated });
		const out = run(dir, '--push').out.replace(/\s+/g, ' ');
		expect(out).toContain('drizzle.config.ts names ./src/generated/subsystems-schema.ts beside ./src/generated/schema.ts');
		expect(out).toContain('could not connect to');
	}, 60_000);
});

describe('project database and indexes', () => {
	it("a reference whose field says index: false is the author's choice: no step asks about an index", async () => {
		const dir = project('unindexed', {
			'codegen.config.yaml': POSTGRES,
			'entities/tag.yaml': TAG,
			'entities/note.yaml':
				'entity: { name: note, plural: notes }\nfields:\n  tag_id: { type: uuid, required: true, index: false }\nrelationships:\n  tag: { type: belongs_to, target: tag, foreign_key: tag_id }\n',
		});
		const { steps } = projectDatabaseSteps(await loadContext({ cwd: dir, skipDetection: true }));
		expect(steps.filter((step) => step.ready.includes('pg_index'))).toEqual([]);
		expect(steps.map((step) => step.on)).toContain('note.tag_id');
	});
});

describe('project database when nothing is needed', () => {
	it('an entity with no tenant and no reference still has a table to ask for', () => {
		const dir = project('one-table', { 'codegen.config.yaml': POSTGRES, 'entities/tag.yaml': TAG });
		expect(run(dir, '--check', '--database-url', NOWHERE).out).toContain('could not connect to');
	}, 60_000);

	it('SQLite takes no steps, and it says so', () => {
		const dir = project('sqlite', { 'codegen.config.yaml': 'target: { database: sqlite, orm: drizzle }\n', 'entities/tag.yaml': TAG });
		const { code, out } = run(dir, '--check');
		expect([code, out.includes('Nothing to check: SQLite needs nothing after its schema')]).toEqual([0, true]);
		expect(out).not.toContain('0 checks');
		expect(JSON.parse(run(dir, '--check', '--json').out)).toMatchObject({ ok: true, checks: 0, note: expect.stringContaining('Nothing to check') });
	}, 60_000);
});

describe("project database and the installed subsystems' tables", () => {
	const JOB_TABLES = SUBSYSTEM_TABLES.jobs!.tables;
	/** The steps of the `subsystems` owner, by what each is on. */
	const asked = async (dir: string) =>
		projectDatabaseSteps(await loadContext({ cwd: dir, skipDetection: true }))
			.steps.filter((step) => step.owner === 'subsystems')
			.map((step) => step.on);

	it('each table of an installed subsystem is one step with nothing to run, and each once', async () => {
		const dir = project('asked', { 'codegen.config.yaml': `runtime: package\n${POSTGRES}subsystems: { install: [events, jobs, bridge] }\n`, 'entities/tag.yaml': TAG });
		expect(await asked(dir)).toEqual(['events: domain_events', ...JOB_TABLES.map((table) => `jobs: ${table}`), 'bridge: bridge_delivery']);
		const { steps } = projectDatabaseSteps(await loadContext({ cwd: dir, skipDetection: true }));
		expect(steps.find((step) => step.on === 'events: domain_events')).toEqual({
			owner: 'subsystems',
			on: 'events: domain_events',
			ready: `to_regclass('"domain_events"') IS NOT NULL`,
			run: null,
			missing: 'there is no table domain_events in the database: run the migration',
			severity: 'error',
		});
		expect(await asked(project('none', { 'codegen.config.yaml': POSTGRES, 'entities/tag.yaml': TAG }))).toEqual([]);
	});

	/** A generated project (vendored), and the CLI in it. */
	async function generated(name: string) {
		const dir = project(name, { 'codegen.config.yaml': `runtime: vendored\n${POSTGRES}`, 'entities/tag.yaml': TAG });
		const ctx = await loadContext({ cwd: dir, skipDetection: true });
		writeDatabaseFiles(ctx, { generatedDir: projectLayout(dir, ctx.config).generated });
		const subsystem = (...args: string[]) => {
			const r = Bun.spawnSync(['bun', CLI, 'subsystem', ...args], { cwd: dir, env: { ...process.env, NO_COLOR: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
			if (r.exitCode !== 0) throw new Error(`${r.stdout.toString()}${r.stderr.toString()}`);
		};
		const file = () => readFileSync(path.join(dir, 'src/generated/database-steps.ts'), 'utf8');
		/** True when the check gets as far as the database: the files are of this YAML. */
		const current = () => run(dir, '--check', '--database-url', NOWHERE).out.includes('could not connect to');
		return { dir, subsystem, file, current };
	}

	it('install and remove write the files again; a memory backend with no table is not asked for', async () => {
		const p = await generated('install');
		p.subsystem('install', 'events');
		expect(p.file()).toContain('events: domain_events');
		expect(p.current()).toBe(true);

		p.subsystem('install', 'cache', '--backend', 'memory');
		expect(await asked(p.dir)).toEqual(['events: domain_events']);
		expect(p.file()).not.toContain('cache_entries');

		p.subsystem('remove', 'events', '--force');
		expect(p.file()).not.toContain('domain_events');
		expect(p.current()).toBe(true);

		// A project generated before the check asked for these: its files lack them, and an install brings them in.
		p.subsystem('install', 'events');
		writeFileSync(path.join(p.dir, 'src/generated/database-steps.ts'), p.file().replace(/\n.*events: domain_events.*/, ''));
		expect(p.current()).toBe(false);
		p.subsystem('install', 'events');
		expect(p.current()).toBe(true);
	}, 120_000);

	it('an install after an edit nobody generated from leaves the files, so the check still stops', async () => {
		const p = await generated('stale');
		writeFileSync(path.join(p.dir, 'entities/note.yaml'), 'entity: { name: note, plural: notes }\nfields:\n  text: { type: string, required: true }\n');
		const before = p.file();
		p.subsystem('install', 'events');
		expect(p.file()).toBe(before);
		expect(run(p.dir, '--check', '--database-url', NOWHERE).out).toContain('has changed since this project was last generated');
	}, 120_000);
});
