/**
 * What the commands say about the three schema files (SCHEMA-1, #348): an older `drizzle.config.ts` that names a file
 * `schema.ts` exports too, a table that already has an owner in the project, and what a dry run would write.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SCHEMA_BARREL_CONTENT } from '../../cli/shared/barrel-generator.js';
import { loadContext } from '../../cli/shared/context.js';
import { drizzleConfigWarning } from '../../cli/shared/drizzle-config.js';
import { grantEverything } from '../../../test/_grant-everything';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const tempDirs: string[] = [];
afterEach(() => {
	for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const PATTERN_STACK = 'target: { database: postgres, orm: drizzle, wiring: pattern-stack, http: none }\n';
const EVENTS = 'subsystems:\n  install: [events]\n';

function project(config: string, files: Record<string, string> = {}): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'schema-files-')));
	tempDirs.push(dir);
	const all = { 'codegen.config.yaml': `paths: { backend_src: src, entities: entities }\n${config}`, 'entities/note.yaml': NOTE, ...files };
	for (const [file, content] of Object.entries(all)) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), content);
	}
	grantEverything(dir);
	return dir;
}

const NOTE = 'entity:\n  name: note\n  plural: notes\nfields:\n  body: { type: string }\n';
const JUNCTION = 'pattern: Junction\nbetween: [note, tag]\n';

function codegen(dir: string, ...args: string[]): { code: number | null; stdout: string; out: string } {
	const r = spawnSync('bun', [CLI, ...args, '--cwd', dir], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
	return { code: r.status, stdout: r.stdout ?? '', out: `${r.stdout ?? ''}${r.stderr ?? ''}`.replace(/\s+/g, ' ') };
}

const drizzleConfig = (schema: string) =>
	`import { defineConfig } from 'drizzle-kit';\n\nexport default defineConfig({\n  schema: ${schema},\n  out: './drizzle',\n  dialect: 'postgresql',\n});\n`;

/** The line every pattern-stack app that an older `project init` wrote has. */
const TWO_FILES = "['./src/generated/schema.ts', './src/generated/subsystems-schema.ts']";
const ONE_FILE = "Write `schema: './src/generated/schema.ts',` there.";
const NOW_IS_SAFE = 'Now is the safe time';

describe('a drizzle.config.ts that names a file schema.ts exports too', () => {
	const warningOf = async (schema: string, files: Record<string, string> = {}, config = EVENTS) =>
		drizzleConfigWarning(
			await loadContext({
				cwd: project(config, { 'drizzle.config.ts': drizzleConfig(schema), 'src/generated/schema.ts': SCHEMA_BARREL_CONTENT, ...files }),
				skipDetection: true,
			}),
		);

	test("an older init's two files: both named, the one line to write, and that now is the time", async () => {
		const warning = await warningOf(TWO_FILES);
		expect(warning).toContain('drizzle.config.ts names ./src/generated/subsystems-schema.ts beside ./src/generated/schema.ts');
		expect(warning).toContain(ONE_FILE);
		expect(warning).toContain(NOW_IS_SAFE);
	});

	test('while schema.ts is an older one: only after `entity new`, because before it the migration drops the tables', async () => {
		const warning = await warningOf(TWO_FILES, { 'src/generated/schema.ts': "export * from '../modules/notes/note.entity';\n" });
		expect(warning).toContain('`codegen entity new --all`');
		expect(warning).toContain('After that command, not before');
		expect(warning).toContain("would drop every subsystem's table");
		expect(warning).not.toContain(NOW_IS_SAFE);
	});

	test("a subsystem's own schema file, the jobs file an older install vendored; other files stay", async () => {
		for (const file of [
			'./src/shared/subsystems/events/domain-events.schema.ts',
			'src/shared/subsystems/events/domain-events.schema',
			'./node_modules/@pattern-stack/codegen/dist/runtime/subsystems/events/domain-events.schema.js',
			'./src/shared/subsystems/events/index.ts',
			'./src/shared/subsystems/events/core.ts',
		]) {
			const warning = await warningOf(`['./src/generated/schema.ts', '${file}']`);
			expect([file, warning]).toEqual([file, expect.stringContaining(ONE_FILE)]);
			expect([file, warning]).toEqual([file, expect.stringContaining('so your next migration drops none')]);
		}
		const jobs = 'subsystems:\n  install: [jobs]\n';
		expect(
			await warningOf("['./src/generated/schema.ts', './src/shared/subsystems/jobs/job-orchestration.schema.ts']", {}, jobs),
		).toContain(ONE_FILE);
		expect(await warningOf("['./src/schema.ts', './src/legacy.ts', './src/generated/subsystems-schema.ts']", {
			'src/schema.ts': "export * from './generated/schema';\n",
		})).toContain("Write `schema: ['./src/schema.ts', './src/legacy.ts'],` there.");
	});

	test("a glob or a folder over the subsystems' files may read a table of the app's own: no promise that none is dropped", async () => {
		for (const file of [
			'./src/shared/subsystems/**/*.schema.ts',
			'./src/shared/subsystems/events/*.ts',
			'./src/shared/subsystems/events',
			'./src/shared/subsystems',
		]) {
			const warning = await warningOf(`['./src/generated/schema.ts', '${file}']`);
			expect([file, warning]).toEqual([file, expect.stringContaining(ONE_FILE)]);
			expect([file, warning]).toEqual([file, expect.stringContaining(`If ${file} also reads a table of your own, name that file there too`)]);
			expect([file, warning]).toEqual([file, expect.not.stringContaining('drops none')]);
		}
	});

	test("the config's own `schema`, not another option's", async () => {
		const files = { 'drizzle.config.ts': drizzleConfig(TWO_FILES).replace('  schema:', "  migrations: { schema: 'public' },\n  schema:") };
		expect(files['drizzle.config.ts'].indexOf('public')).toBeLessThan(files['drizzle.config.ts'].indexOf(TWO_FILES));
		expect(await warningOf(TWO_FILES, files)).toContain(ONE_FILE);
	});

	test('nothing is said when nothing is read twice', async () => {
		for (const schema of [
			// A table of the app's own that sits in a subsystem's folder: taking it out would drop it.
			"['./src/generated/schema.ts', './src/shared/subsystems/events/audit-extra.ts']",
			// The folder of a subsystem that isn't installed.
			"['./src/generated/schema.ts', './src/shared/subsystems/cache/*.ts']",
			"'./src/generated/schema.ts'",
			"['./src/generated/schema.ts', './src/legacy.ts']",
			// The entities' file and the subsystems': the whole schema, once.
			"['./src/generated/entities-schema.ts', './src/generated/subsystems-schema.ts']",
			"'./src/generated/schema.ts' /* not './src/generated/subsystems-schema.ts' */",
			'schemaFiles',
		]) {
			expect([schema, await warningOf(schema)]).toEqual([schema, null]);
		}
		// No subsystem with tables: the second file is empty.
		expect(await warningOf(TWO_FILES, {}, '')).toBeNull();
	});

	test('`subsystem install` says it, after telling to run `entity new`; then `entity new` says now', () => {
		const old = { 'drizzle.config.ts': drizzleConfig(TWO_FILES), 'src/generated/schema.ts': 'export {};\n' };
		for (const config of [PATTERN_STACK, `${PATTERN_STACK}runtime: vendored\n`]) {
			const dir = project(config, old);
			const install = codegen(dir, 'subsystem', 'install', 'events');
			expect(install.code).toBe(0);
			expect(install.out).toContain('After that command, not before, write');

			const entities = codegen(dir, 'entity', 'new', '--all');
			expect(entities.out).toContain(ONE_FILE);
			expect(entities.out).toContain(NOW_IS_SAFE);
			// The re-run of a finished install says it too.
			expect(codegen(dir, 'subsystem', 'install', 'events', '--force').out).toContain(ONE_FILE);
		}
	}, 90_000);

	test('`junction new` says it too, in text and under --json', () => {
		const dir = project(EVENTS, {
			'entities/tag.yaml': NOTE.replaceAll('note', 'tag'),
			'junctions/note_tag.yaml': JUNCTION,
			'drizzle.config.ts': drizzleConfig(TWO_FILES),
		});
		const text = codegen(dir, 'junction', 'new', '--all', '--force');
		expect(text.out).toContain(ONE_FILE);
		expect(text.out).toContain(NOW_IS_SAFE);
		const { stdout } = codegen(dir, 'junction', 'new', '--all', '--force', '--json');
		expect(JSON.parse(stdout).warnings).toContainEqual(expect.stringContaining(ONE_FILE));
	}, 90_000);

	test('under --json both carry it as a warning', () => {
		for (const config of [PATTERN_STACK, '']) {
			const dir = project(config, { 'drizzle.config.ts': drizzleConfig(TWO_FILES) });
			expect(JSON.parse(codegen(dir, 'subsystem', 'install', 'events', '--json').stdout).warnings).toEqual([
				expect.stringContaining('After that command, not before'),
			]);
			const { stdout } = codegen(dir, 'entity', 'new', '--all', '--json');
			expect(JSON.parse(stdout).warnings).toContainEqual(
				expect.stringContaining(NOW_IS_SAFE),
			);
		}
	}, 90_000);
});

describe("an install into a project that already declares the subsystem's table", () => {
	const own = NOTE.replace('  plural: notes\n', '  plural: notes\n  table: domain_events\n');

	for (const runtime of ['vendored', 'package'] as const) {
		test(`${runtime}: refused, saying to delete the entity, and nothing is written`, () => {
			const dir = project(`runtime: ${runtime}\n`, { 'entities/note.yaml': own });
			const before = fs.readFileSync(path.join(dir, 'codegen.config.yaml'), 'utf8');
			// The bridge's own table is free; the events table it references isn't.
			for (const name of ['events', 'bridge']) {
				const r = codegen(dir, 'subsystem', 'install', name);
				expect(r.code).toBe(1);
				expect(r.out).toContain("subsystem 'events' declares this table: delete entity 'note'");
				expect(r.out).not.toContain('[OK]');
			}
			const json = codegen(dir, 'subsystem', 'install', 'events', '--json');
			expect(json.code).toBe(1);
			expect(JSON.parse(json.stdout)).toMatchObject({
				command: 'subsystem install',
				status: 'error',
				error: expect.stringContaining("delete entity 'note'"),
			});
			expect(fs.readFileSync(path.join(dir, 'codegen.config.yaml'), 'utf8')).toBe(before);
			expect(fs.existsSync(path.join(dir, 'src'))).toBe(false);
		}, 60_000);
	}

	test('a memory install that brings no table is not refused', () => {
		const dir = project('runtime: vendored\n', { 'entities/note.yaml': own.replace('domain_events', 'cache_entries') });
		expect(codegen(dir, 'subsystem', 'install', 'cache', '--backend', 'memory').code).toBe(0);
		// A reinstall keeps the memory backend; asking for the one with a table is refused.
		expect(codegen(dir, 'subsystem', 'install', 'cache', '--force').code).toBe(0);
		expect(codegen(dir, 'subsystem', 'install', 'cache', '--backend', 'drizzle', '--force').code).toBe(1);
	}, 60_000);
});

test('a dry run names the three schema files, whatever is installed', () => {
	const THREE = ['schema.ts', 'entities-schema.ts', 'subsystems-schema.ts'].map((f) => `src/generated/${f}`);
	for (const config of [`${PATTERN_STACK}subsystems:\n  install: [jobs]\n`, PATTERN_STACK, '']) {
		const dir = project(config);
		const { barrels } = JSON.parse(codegen(dir, 'entity', 'new', '--all', '--dry-run', '--json').stdout);
		expect(barrels.schemaFiles.map((f: string) => path.relative(dir, f))).toEqual(THREE);
		const text = codegen(dir, 'entity', 'new', '--all', '--dry-run').out;
		for (const file of THREE) expect(text).toContain(file);
		expect(fs.existsSync(path.join(dir, 'src/generated'))).toBe(false);
	}
}, 90_000);
