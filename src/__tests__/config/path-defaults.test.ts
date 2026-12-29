/**
 * PATH-0 (#642, #566, #612) — one default per `paths.*` key, declared once in
 * `PathsConfigSchema`; every reader and every scaffold goes through it.
 * PATH-1 (#645) — `paths.subsystems` is deleted, the `patterns` default derives
 * from `backend_src`, `modules_dir` reaches the tsconfig `include`.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_CODEGEN_CONFIG, parseCodegenConfig } from '../../config/project-config';
import { importSpecifier, projectLayout, tsconfigIncludes } from '../../cli/shared/project-layout';
import { loadContext } from '../../cli/shared/context';
import { buildInitPlan } from '../../cli/shared/init-scaffold';

const REPO = path.resolve(import.meta.dir, '../../..');

const tmpDirs: string[] = [];
function tmp(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'path0-'));
	tmpDirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('the defaults table', () => {
	it('every paths.* key resolves to its one default', () => {
		expect(DEFAULT_CODEGEN_CONFIG.paths).toEqual({
			backend_src: 'src',
			frontend_src: 'apps/frontend/src',
			entities: 'entities',
			events_dir: 'events',
			jobs_dir: 'definitions/jobs',
			providers: 'definitions/providers',
			generated: 'src/generated',
			modules_dir: 'src/modules',
			orchestration_src: 'src/orchestration',
		});
	});

	it('the three derived keys follow paths.backend_src, and yield to an explicit value', () => {
		const { paths } = parseCodegenConfig({ paths: { backend_src: 'apps/backend/src/', generated: 'gen' } }, 't');
		expect(paths.generated).toBe('gen');
		expect(paths.modules_dir).toBe('apps/backend/src/modules');
		expect(paths.orchestration_src).toBe('apps/backend/src/orchestration');
	});

	it('paths.subsystems is not a key: its only honest value is <backend_src>/shared/subsystems (PATH-1)', () => {
		expect(() => parseCodegenConfig({ paths: { subsystems: 'src/shared/subsystems' } }, 't')).toThrow(
			/paths\.subsystems: unknown key/,
		);
		expect(projectLayout('/p', { paths: { backend_src: 'apps/backend/src' } }).subsystems).toBe(
			'/p/apps/backend/src/shared/subsystems',
		);
	});

	it('the patterns default derives from paths.backend_src; an explicit list is taken as-is (PATH-1)', () => {
		expect(DEFAULT_CODEGEN_CONFIG.patterns).toEqual(['src/patterns/*.pattern.ts']);
		expect(parseCodegenConfig({ paths: { backend_src: 'apps/backend/src' } }, 't').patterns).toEqual([
			'apps/backend/src/patterns/*.pattern.ts',
		]);
		expect(parseCodegenConfig({ paths: { backend_src: '.' } }, 't').patterns).toEqual(['patterns/*.pattern.ts']);
		expect(parseCodegenConfig({ patterns: ['lib/*.pattern.ts'] }, 't').patterns).toEqual(['lib/*.pattern.ts']);
		expect(parseCodegenConfig({ patterns: [] }, 't').patterns).toEqual([]);
	});

	it('an empty path is an error, not a silent default', () => {
		expect(() => parseCodegenConfig({ paths: { backend_src: '' } }, 't')).toThrow(/paths\.backend_src/);
	});

	// Charter Q5, resolved by ARCH-0 (#677): there is exactly one backend
	// pipeline, so there is no architecture key to default — using it is the
	// CFG-0 unknown-key error, naming the key and the file.
	it('generate.architecture is an unknown key naming the file (ARCH-0)', () => {
		for (const value of ['clean', 'clean-lite-ps']) {
			expect(() =>
				parseCodegenConfig({ generate: { architecture: value } }, 'apps/api/codegen.config.yaml'),
			).toThrow(
				/apps\/api\/codegen\.config\.yaml is not a valid codegen\.config\.yaml:\n {2}- generate\.architecture: unknown key/,
			);
		}
		expect(DEFAULT_CODEGEN_CONFIG.generate).toEqual({ frontend: false, semantic: false, trpc: false, mcp: false });
	});

	it('the clean pipeline toggles are unknown keys too (ARCH-0)', () => {
		for (const key of ['drizzleSchema', 'commands', 'queries', 'dtos']) {
			expect(() => parseCodegenConfig({ generate: { [key]: true } }, 't')).toThrow(
				new RegExp(`generate\\.${key}: unknown key`),
			);
		}
	});

	// ARCH-1 (#682): the config surface only the deleted `clean` pipeline read.
	// One named case per deleted block — each must be the CFG-0 unknown-key
	// error, naming the key AND the file.
	it('naming: is an unknown key naming the file (ARCH-1)', () => {
		expect(() =>
			parseCodegenConfig({ naming: { fileCase: 'kebab-case' } }, 'apps/api/codegen.config.yaml'),
		).toThrow(
			/apps\/api\/codegen\.config\.yaml is not a valid codegen\.config\.yaml:\n {2}- naming: unknown key/,
		);
	});

	it('database: is an unknown key naming the file (ARCH-1)', () => {
		expect(() =>
			parseCodegenConfig({ database: { dialect: 'postgres' } }, 'apps/api/codegen.config.yaml'),
		).toThrow(
			/apps\/api\/codegen\.config\.yaml is not a valid codegen\.config\.yaml:\n {2}- database: unknown key/,
		);
	});

	// ARCH-1 deleted the old `behaviors: { strategy }` block; `behaviors:` is now
	// the behavior-column defaults block (`timezone`, #845), so the deleted
	// key is an unknown key one level down.
	it('behaviors.strategy: is an unknown key naming the file (ARCH-1)', () => {
		expect(() =>
			parseCodegenConfig({ behaviors: { strategy: 'inline' } }, 'apps/api/codegen.config.yaml'),
		).toThrow(
			/apps\/api\/codegen\.config\.yaml is not a valid codegen\.config\.yaml:\n {2}- behaviors\.strategy: unknown key/,
		);
	});

	it('every deleted locations.* name is an unknown key naming the file (ARCH-1)', () => {
		const deleted = [
			'backendDomain',
			'backendCommands',
			'backendQueries',
			'backendSchemas',
			'backendDrizzle',
			'backendRepositories',
			'backendDatabaseModule',
			'backendControllers',
			'backendModules',
			'backendConstants',
			'backendAuthGuard',
			'backendCurrentUserDecorator',
			'backendElectricService',
			'backendElectricModule',
			'dbSchemaServer',
			'dbSchemaClient',
			'dbMigrations',
			'dbContextEngine',
		];
		for (const name of deleted) {
			expect(() =>
				parseCodegenConfig(
					{ locations: { [name]: { path: 'src/x' } } },
					'apps/api/codegen.config.yaml',
				),
			).toThrow(
				new RegExp(
					`apps/api/codegen\\.config\\.yaml is not a valid codegen\\.config\\.yaml:\\n {2}- locations\\.${name}: unknown key`,
				),
			);
		}
	});

	it('the surviving locations.* names still parse (ARCH-1)', () => {
		// The frontend emitter reads exactly these (load-context.ts).
		for (const name of ['frontendGenerated', 'frontendCollectionsAuth']) {
			expect(() =>
				parseCodegenConfig({ locations: { [name]: { path: 'src/x', import: '@x' } } }, 't'),
			).not.toThrow();
		}
	});

	it('each option the generated row types replaced is an error that says what is there instead', () => {
		const removed: [string, Record<string, unknown>, RegExp][] = [
			['locations.dbEntities', { locations: { dbEntities: { import: '@x' } } }, /generated, in `rows\/`/],
			['frontend.parsers', { frontend: { parsers: {} } }, /read by its column's type/],
			['frontend.sync.columnMapper', { frontend: { sync: { columnMapper: null } } }, /printed from the YAML/],
			['frontend.sync.columnMapperNeedsCall', { frontend: { sync: { columnMapperNeedsCall: true } } }, /printed from the YAML/],
		];
		for (const [key, config, instead] of removed) {
			const parse = () => parseCodegenConfig(config, 't');
			expect(parse).toThrow(`'${key}' was removed`);
			expect(parse).toThrow(instead);
		}
	});
});

describe('no reader carries its own default literal', () => {
	// A fallback literal for a `paths.*` value, or the deleted `app/backend/src`
	// default, anywhere outside the schema is a second default (I1). So is a
	// fallback that BUILDS a path (`?? path.resolve(cwd, 'entities')`): a value
	// that already resolved through the schema never needs one.
	const FALLBACKS = [
		/['"]app\/backend\/src['"]/,
		/\?\?\s*['"](?:src|entities|events|src\/generated|definitions\/(?:jobs|providers))['"]/,
		/\|\|\s*['"]src['"]/,
		/\?\?\s*path\.(?:resolve|join)\(/,
		/\|\|\s*path\.(?:resolve|join)\(/,
		// PATH-1: the `patterns` default is the schema's, derived from
		// `backend_src`; a backend module lives under `paths.modules_dir`,
		// never `<something>/modules`.
		/['"`]src\/patterns\//,
		/\$\{[^}]*\}\/modules\b/,
	];

	// Exact, asserted-present exceptions: a `?? path.…(` that derives from an
	// already-resolved value and is not a `paths.*` default.
	const NOT_A_PATHS_DEFAULT = [
		// The junctions directory is not a `paths.*` key — PathsConfigSchema
		// declares none, so there is no schema default to defer to.
		"src/cli/shared/relations-generator.ts: junctionsDir: opts.junctionsDir ?? path.resolve(ctx.cwd, 'junctions'),",
		"src/cli/shared/semantic-generator.ts: junctionsDir: opts.junctionsDir ?? path.resolve(ctx.cwd, 'junctions'),",
		"src/emitters/frontend/load-context.ts: const junctionsDir = opts.junctionsDir ?? path.resolve(cwd, JUNCTIONS_DIR);",
		"src/emitters/relations/load-context.ts: const junctionsDir = opts.junctionsDir ?? path.resolve(cwd, JUNCTIONS_DIRNAME);",
		"src/emitters/semantic/load-context.ts: const junctionsDir = opts.junctionsDir ?? path.resolve(cwd, JUNCTIONS_DIRNAME);",
		// The relations and semantic emitters are callable with no config at all
		// (`config: … | null`). Their CLI callers resolve `entities` from the
		// schema; these are the standalone fallbacks.
		"src/emitters/relations/load-context.ts: opts.entitiesDir ?? path.resolve(cwd, config?.paths?.entities ?? ENTITIES_DIRNAME);",
		"src/emitters/semantic/load-context.ts: opts.entitiesDir ?? path.resolve(cwd, config?.paths?.entities ?? ENTITIES_DIRNAME);",
		// `copyRuntime`'s option: the parent of the install target it was handed.
		"src/cli/shared/runtime-copier.ts: const depsTargetRoot = opts.depsTargetRoot ?? path.resolve(targetDir, '..');",
	];

	it('src/ and templates/ are clean', () => {
		const offenders: string[] = [];
		const walk = (dir: string) => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) {
					if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(full);
				} else if (/\.(ts|js|mjs|t)$/.test(entry.name)) {
					fs.readFileSync(full, 'utf-8')
						.split('\n')
						.forEach((line, i) => {
							if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
							if (FALLBACKS.some((re) => re.test(line))) {
								offenders.push(`${path.relative(REPO, full)}: ${line.trim()}`);
							}
						});
				}
			}
		};
		walk(path.join(REPO, 'src'));
		walk(path.join(REPO, 'templates'));
		// Exact both ways: a new fallback fails, and so does a stale exception.
		expect(offenders.sort()).toEqual([...NOT_A_PATHS_DEFAULT].sort());
	});
});

describe('projectLayout / importSpecifier', () => {
	const layout = projectLayout('/p', {
		paths: { backend_src: 'apps/backend/src', generated: 'apps/backend/codegen' },
	});

	it('derives the keyless files from backend_src', () => {
		expect(layout.appModule).toBe('/p/apps/backend/src/app.module.ts');
		expect(layout.databaseModule).toBe('/p/apps/backend/src/shared/database/database.module.ts');
		expect(layout.shared).toBe('/p/apps/backend/src/shared');
		expect(layout.workerTs).toBe('/p/apps/backend/src/worker.ts');
	});

	it('specifiers are relative to the emitting file', () => {
		expect(importSpecifier(layout.appModule, path.join(layout.generated, 'modules'))).toBe('../codegen/modules');
		expect(importSpecifier(layout.appModule, layout.databaseModule)).toBe('./shared/database/database.module');
		expect(importSpecifier('/p/src/app.module.ts', '/p/src/generated/modules.ts')).toBe('./generated/modules');
	});

	it('tsconfig include covers a generated dir outside backend_src', () => {
		expect(tsconfigIncludes(layout)).toEqual(['apps/backend/src/**/*', 'apps/backend/codegen/**/*']);
		expect(tsconfigIncludes(projectLayout('/p', null))).toEqual(['src/**/*']);
	});

	it('tsconfig include covers a modules_dir outside backend_src (PATH-1)', () => {
		const outside = projectLayout('/p', { paths: { backend_src: 'apps/backend/src', modules_dir: 'apps/backend/domain' } });
		expect(tsconfigIncludes(outside)).toEqual([
			'apps/backend/src/**/*',
			'apps/backend/domain/**/*',
		]);
		const inside = projectLayout('/p', { paths: { backend_src: 'apps/backend/src', modules_dir: 'apps/backend/src/domain' } });
		expect(tsconfigIncludes(inside)).toEqual(['apps/backend/src/**/*']);
	});
});

describe('project init honours an existing config (#566, #612)', () => {
	it('every target and every emitted specifier follows paths.*', async () => {
		const cwd = tmp();
		fs.writeFileSync(
			path.join(cwd, 'codegen.config.yaml'),
			'runtime: vendored\npaths:\n  backend_src: apps/backend/src\n  generated: apps/backend/codegen\n  entities: definitions/entities\n',
		);
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'vendored', withTsconfig: true });
		const rel = plan.entries.map((e) => e.relPath);
		for (const r of rel) {
			// Project-root config files sit beside codegen.config.yaml; their contents follow paths.* (below).
			if (r === 'codegen.config.yaml' || r === 'tsconfig.json' || r === 'drizzle.config.ts' || r === '.gitignore') continue;
			expect(r).toMatch(/^(apps\/backend\/(src|codegen)\/|definitions\/entities)/);
		}
		const content = (r: string) => plan.entries.find((e) => e.relPath === r)!.content!;
		expect(content('drizzle.config.ts')).toContain("schema: './apps/backend/codegen/schema.ts'");
		expect(rel).toContain('apps/backend/src/shared/base-classes/base-repository.ts');
		expect(content('apps/backend/src/app.module.ts')).toContain("from '../codegen/modules'");
		expect(content('apps/backend/src/app.module.ts')).toContain("from './shared/database/database.module'");
		expect(content('apps/backend/src/schema.ts')).toContain("export * from '../codegen/schema';");
		expect(rel).toContain('definitions/entities/README.md');
		const tsconfig = JSON.parse(content('tsconfig.json'));
		expect(tsconfig.compilerOptions.paths['@shared/*']).toEqual(['./apps/backend/src/shared/*']);
		expect(tsconfig.include).toContain('apps/backend/codegen/**/*');
	});

	it('the default layout is byte-identical to before (#612 specifiers)', async () => {
		const cwd = tmp();
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'package', withTsconfig: true });
		const content = (r: string) => plan.entries.find((e) => e.relPath === r)!.content!;
		expect(content('src/app.module.ts')).toContain("import { DatabaseModule } from './shared/database/database.module';");
		expect(content('src/app.module.ts')).toContain("import { GENERATED_MODULES } from './generated/modules';");
		expect(content('src/schema.ts')).toContain("export * from './generated/schema';");
		expect(content('tsconfig.json')).toContain('"@shared/*": ["./src/shared/*"]');
		expect(content('tsconfig.json')).toContain('    "src/**/*",\n    "drizzle.config.ts"');
	});
});
