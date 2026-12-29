/**
 * Tests for the project noun — init scaffold planner, tsconfig merge,
 * and the NounModule summary/hints behavior.
 */

import { spawnSync } from 'node:child_process';
import { WAYS_IN_NAMES } from '../../schema/expose';
import { SYNC_LAYERS } from '../../targets/sync.js';
import { HTTP_LAYERS } from '../../targets/http';
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import ts from 'typescript';

import projectNoun from '../../cli/commands/project.js';
import {
	buildInitPlan,
	CONFIG_SCHEMA_MODELINE,
	writePlan,
	mergeTsconfig,
	mergeFrontendDeps,
	loadRuntimeFile,
	VENDORED_RUNTIME_FILES,
	vendoredRuntimeFiles,
	otherWiringVendoredFiles,
	InitRefusal,
} from '../../cli/shared/init-scaffold.js';
import { syncVendoredRuntime } from '../../cli/commands/project-update.js';
import { loadContext } from '../../cli/shared/context.js';
import { projectLayout } from '../../cli/shared/project-layout.js';
import {
	FRONTEND_DEP_OVERRIDES,
	FRONTEND_EMITTED_DEPS,
	FRONTEND_LOCKSTEP_DEPS,
} from '../../emitters/frontend/deps.js';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

let tempRoots: string[] = [];

function mkTempDir(prefix: string): string {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), `project-${prefix}-`));
	tempRoots.push(d);
	return d;
}

afterEach(() => {
	for (const r of tempRoots) {
		try {
			fs.rmSync(r, { recursive: true, force: true });
		} catch {
			// ignore
		}
	}
	tempRoots = [];
});

// ---------------------------------------------------------------------------
// NounModule shape
// ---------------------------------------------------------------------------

describe('project NounModule', () => {
	test('exports name=project with all thirteen commands (SET-1 added settings, ACCESS-1 access, SYNC-1 sync, DATABASE-1 database)', () => {
		expect(projectNoun.name).toBe('project');
		expect(projectNoun.commandClasses.length).toBe(13);
		expect(typeof projectNoun.summary).toBe('function');
		expect(typeof projectNoun.hints).toBe('function');
	});

	test('summary reports uninitialized for a fresh directory', async () => {
		const cwd = mkTempDir('unset');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const pane = await projectNoun.summary(ctx);
		expect(pane.title).toBe('project');
		expect(Array.isArray(pane.body)).toBe(true);
		const body = (pane.body as string[]).join('\n');
		expect(body).toContain('not initialized');
	});

	test('hints include codegen init when uninitialized', async () => {
		const cwd = mkTempDir('unset2');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const hints = await projectNoun.hints(ctx);
		expect(hints.some((h) => h.command.includes('init'))).toBe(true);
	});

	test('summary reports initialized when codegen.config.yaml exists', async () => {
		const cwd = mkTempDir('initialized');
		fs.writeFileSync(
			path.join(cwd, 'codegen.config.yaml'),
			'generate:\n  frontend: false\n'
		);
		const ctx = await loadContext({ cwd, skipDetection: true });
		const pane = await projectNoun.summary(ctx);
		const body = (pane.body as string[]).join('\n');
		expect(body).toContain('initialized');
		// backend is the only backend pipeline — nothing to report (ARCH-0).
		expect(body).not.toContain('architecture');
	});
});

// ---------------------------------------------------------------------------
// tsconfig merge
// ---------------------------------------------------------------------------

const DEFAULT_LAYOUT = projectLayout('/p', null);

describe('mergeTsconfig', () => {
	test('adds missing aliases to a minimal tsconfig', () => {
		const raw = JSON.stringify({ compilerOptions: {} });
		const res = mergeTsconfig(raw, DEFAULT_LAYOUT);
		expect(res.unchanged).toBe(false);
		expect(res.added).toContain('@shared/*');
		expect(res.added).toContain('@modules/*');
		expect(res.added).toContain('@generated/*');
		const parsed = JSON.parse(res.content);
		expect(parsed.compilerOptions.paths['@shared/*']).toEqual(['./src/shared/*']);
	});

	test('is idempotent — second merge reports unchanged', () => {
		const raw = JSON.stringify({ compilerOptions: {} });
		const once = mergeTsconfig(raw, DEFAULT_LAYOUT);
		const twice = mergeTsconfig(once.content, DEFAULT_LAYOUT);
		// Decorator flags were just set, so the second pass adds nothing
		// except the already-set ones that trigger unchanged=true.
		expect(twice.added).toHaveLength(0);
		expect(twice.unchanged).toBe(true);
	});

	test('does not clobber pre-existing aliases', () => {
		const raw = JSON.stringify({
			compilerOptions: {
				paths: { '@shared/*': ['./custom/shared/*'] },
			},
		});
		const res = mergeTsconfig(raw, DEFAULT_LAYOUT);
		const parsed = JSON.parse(res.content);
		// User's custom target is preserved
		expect(parsed.compilerOptions.paths['@shared/*']).toEqual(['./custom/shared/*']);
		// But missing ones are added
		expect(parsed.compilerOptions.paths['@modules/*']).toEqual(['./src/modules/*']);
	});

	test('aliases follow paths.* (PATH-0, #566)', () => {
		const layout = projectLayout('/p', {
			paths: { backend_src: 'apps/backend/src', generated: 'apps/backend/codegen' },
		});
		const parsed = JSON.parse(mergeTsconfig(JSON.stringify({ compilerOptions: {} }), layout).content);
		expect(parsed.compilerOptions.paths).toEqual({
			'@shared/*': ['./apps/backend/src/shared/*'],
			'@modules/*': ['./apps/backend/src/modules/*'],
			'@generated/*': ['./apps/backend/codegen/*'],
		});
	});

	test('tolerates JSONC comments', () => {
		const raw = `{
			// leading comment
			"compilerOptions": {
				/* inline block */
				"strict": true,
			}
		}`;
		const res = mergeTsconfig(raw, DEFAULT_LAYOUT);
		expect(res.unchanged).toBe(false);
		expect(res.added).toContain('@shared/*');
		const parsed = JSON.parse(res.content);
		expect(parsed.compilerOptions.strict).toBe(true);
	});

	test('adds decorator flags when missing', () => {
		const raw = JSON.stringify({ compilerOptions: {} });
		const res = mergeTsconfig(raw, DEFAULT_LAYOUT);
		const parsed = JSON.parse(res.content);
		expect(parsed.compilerOptions.experimentalDecorators).toBe(true);
		expect(parsed.compilerOptions.emitDecoratorMetadata).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// mergeFrontendDeps (ADR-038 FE-4)
// ---------------------------------------------------------------------------

describe('mergeFrontendDeps', () => {
	test('adds every version-pairing dep to a package.json with none', () => {
		const raw = JSON.stringify({ name: 'fe', dependencies: { react: '^19.0.0' } });
		const res = mergeFrontendDeps(raw);
		expect(res.unchanged).toBe(false);
		const deps = JSON.parse(res.content).dependencies;
		for (const [pkg, range] of Object.entries(FRONTEND_EMITTED_DEPS)) {
			expect(deps[pkg]).toBe(range);
		}
		// existing unrelated dep preserved
		expect(deps.react).toBe('^19.0.0');
	});

	// ── FE-0 review follow-up: the lockstep set is corrected, not preserved ──

	test('corrects pre-FE-0 caret ranges on the lockstep set, and says so', () => {
		// What `project init` wrote before FE-0 — the ranges that split the tree
		// into four @tanstack/db copies. Re-running init must not keep them.
		const raw = JSON.stringify({
			dependencies: {
				'@tanstack/db': '^0.5.11',
				'@tanstack/react-db': '^0.1.55',
				'@tanstack/electric-db-collection': '^0.2.11',
				'@tanstack/query-db-collection': '^1.0.6',
			},
		});
		const res = mergeFrontendDeps(raw);
		const deps = JSON.parse(res.content).dependencies;
		for (const [pkg, pin] of Object.entries(FRONTEND_LOCKSTEP_DEPS)) {
			expect(deps[pkg]).toBe(pin);
		}
		expect(res.corrected).toEqual([
			`@tanstack/db ^0.5.11 → ${FRONTEND_LOCKSTEP_DEPS['@tanstack/db']}`,
			`@tanstack/react-db ^0.1.55 → ${FRONTEND_LOCKSTEP_DEPS['@tanstack/react-db']}`,
			`@tanstack/electric-db-collection ^0.2.11 → ${FRONTEND_LOCKSTEP_DEPS['@tanstack/electric-db-collection']}`,
			`@tanstack/query-db-collection ^1.0.6 → ${FRONTEND_LOCKSTEP_DEPS['@tanstack/query-db-collection']}`,
		]);
		expect(res.added).not.toContain('@tanstack/db');
	});

	test('corrects one lockstep package moved without the other three', () => {
		const raw = JSON.stringify({
			dependencies: { ...FRONTEND_EMITTED_DEPS, '@tanstack/react-db': '0.1.80' },
			overrides: { ...FRONTEND_DEP_OVERRIDES },
		});
		const res = mergeFrontendDeps(raw);
		expect(res.unchanged).toBe(false);
		expect(res.added).toEqual([]);
		expect(res.corrected).toEqual([
			`@tanstack/react-db 0.1.80 → ${FRONTEND_LOCKSTEP_DEPS['@tanstack/react-db']}`,
		]);
		expect(mergeFrontendDeps(res.content).unchanged).toBe(true);
	});

	test('the lockstep set is exactly the four @tanstack/db-bearing packages', () => {
		expect(Object.keys(FRONTEND_LOCKSTEP_DEPS).sort()).toEqual([
			'@tanstack/db',
			'@tanstack/electric-db-collection',
			'@tanstack/query-db-collection',
			'@tanstack/react-db',
		]);
		for (const [pkg, pin] of Object.entries(FRONTEND_LOCKSTEP_DEPS)) {
			expect((FRONTEND_EMITTED_DEPS as Record<string, string>)[pkg]).toBe(pin);
		}
	});

	test('preserves an existing dep version — only adds missing keys', () => {
		const raw = JSON.stringify({
			dependencies: { '@tanstack/react-query': '^5.99.0' },
		});
		const res = mergeFrontendDeps(raw);
		const deps = JSON.parse(res.content).dependencies;
		// outside the lockstep set, the consumer's chosen range wins
		expect(deps['@tanstack/react-query']).toBe('^5.99.0');
		expect(res.added).not.toContain('@tanstack/react-query');
		expect(res.added).toContain('@pattern-stack/frontend-patterns');
	});

	test('is idempotent — re-merging the merged output reports unchanged', () => {
		const raw = JSON.stringify({ dependencies: {} });
		const once = mergeFrontendDeps(raw);
		const twice = mergeFrontendDeps(once.content);
		expect(twice.unchanged).toBe(true);
		expect(twice.added).toHaveLength(0);
	});

	test('returns parseError + unchanged on invalid JSON (never throws)', () => {
		const res = mergeFrontendDeps('{ not json');
		expect(res.parseError).toBeDefined();
		expect(res.unchanged).toBe(true);
	});

	// ── FE-0 (#620): the overrides half of the contract ──────────────────────

	test('adds the @tanstack/db override (belt-and-braces on the pins)', () => {
		const res = mergeFrontendDeps(JSON.stringify({ dependencies: {} }));
		const parsed = JSON.parse(res.content);
		for (const [pkg, spec] of Object.entries(FRONTEND_DEP_OVERRIDES)) {
			expect(parsed.overrides[pkg]).toBe(spec);
		}
		expect(res.added).toContain('overrides.@tanstack/db');
	});

	test('rewrites an override that would force another copy', () => {
		const raw = JSON.stringify({
			dependencies: {},
			overrides: { '@tanstack/db': '0.5.11', other: '1.0.0' },
		});
		const res = mergeFrontendDeps(raw);
		expect(JSON.parse(res.content).overrides).toEqual({ ...FRONTEND_DEP_OVERRIDES, other: '1.0.0' });
		expect(res.corrected).toContain('overrides.@tanstack/db 0.5.11 → $@tanstack/db');
	});

	test('adds only the overrides when every dependency is already present', () => {
		const raw = JSON.stringify({ dependencies: { ...FRONTEND_EMITTED_DEPS } });
		const res = mergeFrontendDeps(raw);
		expect(res.unchanged).toBe(false);
		expect(res.added).toEqual(['overrides.@tanstack/db']);
	});

	test('the override target is a direct dependency, so `$name` resolves', () => {
		// `overrides: { X: '$X' }` means "resolve every copy of X to the version
		// the DIRECT dependency X declares". If X were not a direct dependency the
		// reference would not resolve and the four-copy tree would come back.
		for (const pkg of Object.keys(FRONTEND_DEP_OVERRIDES)) {
			const spec = (FRONTEND_DEP_OVERRIDES as Record<string, string>)[pkg];
			if (!spec?.startsWith('$')) continue;
			expect(Object.keys(FRONTEND_EMITTED_DEPS)).toContain(spec.slice(1));
		}
	});
});

// ---------------------------------------------------------------------------
// FE-0 (#620) — the version-pairing contract's own invariants
// ---------------------------------------------------------------------------

describe('FRONTEND_EMITTED_DEPS', () => {
	/**
	 * `@tanstack/react-db`, `@tanstack/electric-db-collection` and
	 * `@tanstack/query-db-collection` each declare `@tanstack/db` as an EXACT
	 * dependency and release in lockstep. A caret on any of them lets the tree
	 * split into several `@tanstack/db` copies — several type identities — and
	 * the emitted collections stop compiling (docs/specs/FE-0.md).
	 *
	 * `just test-smoke-frontend` proves the consequence against a real install;
	 * this fails in milliseconds and says why.
	 */
	const LOCKSTEP = [
		'@tanstack/db',
		'@tanstack/react-db',
		'@tanstack/electric-db-collection',
		'@tanstack/query-db-collection',
	] as const;

	test('every lockstep package is pinned exactly — no range prefix', () => {
		for (const pkg of LOCKSTEP) {
			const range = (FRONTEND_EMITTED_DEPS as Record<string, string>)[pkg];
			expect(range, `${pkg} is missing from the pairing`).toBeDefined();
			expect(range, `${pkg} must be an exact pin, got '${range}'`).toMatch(
				/^\d+\.\d+\.\d+$/,
			);
		}
	});

	test('declares @electric-sql/client, which the emitted collections import', () => {
		// `snakeCamelMapper`. It resolved only by hoisting before FE-0.
		expect(FRONTEND_EMITTED_DEPS).toHaveProperty('@electric-sql/client');
	});

	test('stays on the frontend-patterns alpha line — 1.0.0 ships no sync layer', () => {
		// The published 1.0.0 has no dist/sync (no createStore / createEntityHooks)
		// and is not dist-tagged `latest` — docs/specs/FE-REL.md §2.1.
		expect(FRONTEND_EMITTED_DEPS['@pattern-stack/frontend-patterns']).toContain('alpha');
	});
});

// ---------------------------------------------------------------------------
// init plan
// ---------------------------------------------------------------------------

describe('buildInitPlan', () => {
	test('vendored mode: plans codegen.config.yaml + shared shims + barrels for a fresh dir', async () => {
		const cwd = mkTempDir('plan');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'vendored' });
		const paths = plan.entries.map((e) => e.relPath);

		expect(paths).toContain('codegen.config.yaml');
		expect(paths).toContain('src/shared/database/database.module.ts');
		expect(paths).toContain('src/shared/constants/tokens.ts');
		expect(paths).toContain('src/shared/types/drizzle.ts');
		expect(paths).toContain('src/shared/base-classes/base-repository.ts');
		expect(paths).toContain('src/shared/base-classes/with-analytics.ts');
		expect(paths).toContain('src/shared/pipes/zod-validation.pipe.ts');
		expect(paths).toContain('src/generated/modules.ts');
		expect(paths).toContain('src/generated/schema.ts');
		expect(paths).toContain('src/app.module.ts');
		expect(paths).toContain('src/schema.ts');
		expect(paths).toContain('entities');
		expect(paths).toContain('entities/README.md');

		// No backend-architecture key: backend is the only pipeline (ARCH-0).
		const config = plan.entries.find((e) => e.relPath === 'codegen.config.yaml');
		expect(config?.content).not.toContain('architecture');
	});

	test('package mode (default): vendors NOTHING and writes runtime: package (ADR-037)', async () => {
		const cwd = mkTempDir('plan-package');
		const ctx = await loadContext({ cwd, skipDetection: true });
		// No runtimeMode → default `package`.
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true });
		const paths = plan.entries.map((e) => e.relPath);

		// Config + app scaffold + the always-local database module still emit.
		expect(paths).toContain('codegen.config.yaml');
		expect(paths).toContain('src/shared/database/database.module.ts');
		expect(paths).toContain('src/generated/modules.ts');
		expect(paths).toContain('src/app.module.ts');
		// But NO vendored runtime closure under src/shared/{base-classes,types,…}.
		expect(paths).not.toContain('src/shared/base-classes/base-repository.ts');
		expect(paths).not.toContain('src/shared/constants/tokens.ts');
		expect(paths).not.toContain('src/shared/types/drizzle.ts');
		expect(paths).not.toContain('src/shared/pipes/zod-validation.pipe.ts');

		const config = plan.entries.find((e) => e.relPath === 'codegen.config.yaml');
		expect(config?.content).toContain('runtime: package');
	});

	test('the config starts with the editor-schema line and declares the default target (ADR-047)', async () => {
		const cwd = mkTempDir('plan-target');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true });
		const config = plan.entries.find((e) => e.relPath === 'codegen.config.yaml')!.content!;
		expect(config.split('\n')[0]).toBe(CONFIG_SCHEMA_MODELINE);
		// The line points at a file the package ships.
		const schemaRel = CONFIG_SCHEMA_MODELINE.split('$schema=./node_modules/@pattern-stack/codegen/')[1]!;
		expect(fs.existsSync(path.resolve(import.meta.dir, '../../..', schemaRel))).toBe(true);
		const parsed = (await import('yaml')).parse(config) as { target?: unknown };
		expect(parsed.target).toEqual({ database: 'postgres', orm: 'drizzle' });
	});

	test('the written config parses through CodegenConfigSchema', async () => {
		const cwd = mkTempDir('plan-config-parses');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true });
		writePlan(plan);
		const reloaded = await loadContext({ cwd, skipDetection: true });
		expect(reloaded.config?.target).toEqual({ database: 'postgres', orm: 'drizzle' });
	});

	test('writes drizzle.config.ts pointed at the generated schema barrel', async () => {
		const cwd = mkTempDir('plan-drizzle-config');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true });
		const entry = plan.entries.find((e) => e.relPath === 'drizzle.config.ts');
		expect(entry?.action).toBe('create');
		expect(entry?.content).toContain("schema: './src/generated/schema.ts'");
		expect(entry?.content).toContain("dialect: 'postgresql'");
		expect(entry?.content).toContain("import { loadSettings } from '@pattern-stack/codegen/runtime/settings';");
		expect(entry?.content).toContain("loadSettings({ database: { url: { env: 'DATABASE_URL', secret: true, format: 'string' } } }).database.url");
		// The module it reads exports the entities' tables and the subsystems', both written empty (SCHEMA-1, #348).
		const content = (rel: string) => plan.entries.find((e) => e.relPath === rel)?.content;
		expect(content('src/generated/schema.ts')).toContain("export * from './entities-schema';\nexport * from './subsystems-schema';\n");
		expect(content('src/generated/entities-schema.ts')).toContain('export {};');
		expect(content('src/generated/subsystems-schema.ts')).toContain('export {};');
		expect(content('src/generated/relations.ts')).toContain("import * as schema from './entities-schema';");
	});

	test('never overwrites an existing drizzle.config.ts without --force', async () => {
		const cwd = mkTempDir('plan-drizzle-keep');
		fs.writeFileSync(path.join(cwd, 'drizzle.config.ts'), '// mine\n');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true });
		expect(plan.entries.find((e) => e.relPath === 'drizzle.config.ts')?.action).toBe('skip');
	});

	test('writes a .gitignore that keeps the settings’ values out of git, and leaves one that is there', async () => {
		const cwd = mkTempDir('plan-gitignore');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const planned = async (force = false) => (await buildInitPlan(ctx, { cwd, skipScan: true, force })).entries.find((e) => e.relPath === '.gitignore')!;
		const entry = await planned();
		expect(entry.action).toBe('create');
		fs.writeFileSync(entry.path, entry.content!);
		spawnSync('git', ['init', '-q'], { cwd });
		const { stdout } = spawnSync('git', ['check-ignore', '.env', '.env.local', '.env.example', 'node_modules/a/index.js', 'src/generated/schema.ts'], { cwd, encoding: 'utf8' });
		expect(stdout.trim().split('\n')).toEqual(['.env', '.env.local', 'node_modules/a/index.js']);
		expect((await planned(true)).action).toBe('skip');
	});

	test('vendored mode: writes runtime: vendored into the config (ADR-037)', async () => {
		const cwd = mkTempDir('plan-vendored-cfg');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'vendored' });
		const config = plan.entries.find((e) => e.relPath === 'codegen.config.yaml');
		expect(config?.content).toContain('runtime: vendored');
	});

	test('vendored mode: vendors the ambient-scope primitive (tenant-context) into base-classes', async () => {
		const cwd = mkTempDir('tenantctx');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'vendored' });
		const paths = plan.entries.map((e) => e.relPath);
		expect(paths).toContain('src/shared/base-classes/tenant-context.ts');
	});

	test('generated main.ts persists Swagger auth', async () => {
		const cwd = mkTempDir('maints');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true });
		const mainTs = plan.entries.find((e) => e.relPath === 'src/main.ts');
		expect(mainTs?.content).toBeDefined();
		// Swagger "Authorize" token survives reloads → keeps flowing as a header.
		expect(mainTs!.content).toContain('persistAuthorization: true');
	});

	test("generated main.ts serves the document with its tag groups, over the generator's facts", async () => {
		const cwd = mkTempDir('maints-groups');
		const ctx = await loadContext({ cwd, skipDetection: true });
		for (const runtimeMode of ['package', 'vendored'] as const) {
			const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode });
			const mainTs = plan.entries.find((e) => e.relPath === 'src/main.ts')!.content!;
			expect(mainTs).toContain('const document = withTagGroups(nestDocument, OPENAPI_GROUPS);');
			expect(mainTs).toContain('plugins: NEST_SWAGGER_PLUGINS');
			expect(mainTs).toContain('SwaggerModule.setup(openapiConfig.path, app, document, {');
			expect(mainTs).toContain("import { OPENAPI_GROUPS } from './generated/openapi-groups';");
			// Before the first `entity new`, the file main.ts imports is there, with no group yet.
			const facts = plan.entries.find((e) => e.relPath === 'src/generated/openapi-groups.ts')!.content!;
			expect(facts).toContain('"groups": []');
		}
	});

	test('vendored mode: plans the ZodValidationPipe scaffold under src/shared/pipes (task #23)', async () => {
		const cwd = mkTempDir('zodpipe');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'vendored' });
		const paths = plan.entries.map((e) => e.relPath);
		expect(paths).toContain('src/shared/pipes/zod-validation.pipe.ts');
	});

	test('vendored mode: plans @shared/eav-helpers scaffold (task #23)', async () => {
		const cwd = mkTempDir('eavhelpers');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'vendored' });
		const paths = plan.entries.map((e) => e.relPath);
		expect(paths).toContain('src/shared/eav-helpers.ts');
	});

	test('skips existing files (idempotent)', async () => {
		const cwd = mkTempDir('idempotent');
		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), '# existing\n');

		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true });
		const configEntry = plan.entries.find((e) => e.relPath === 'codegen.config.yaml');
		expect(configEntry?.action).toBe('skip');
		expect(configEntry?.reason).toContain('already exists');
	});

	test('--force flips skip to overwrite on existing files', async () => {
		const cwd = mkTempDir('force');
		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), '# existing\n');

		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, {
			cwd,
			force: true,
			skipScan: true,
		});
		const configEntry = plan.entries.find((e) => e.relPath === 'codegen.config.yaml');
		expect(configEntry?.action).toBe('overwrite');
	});

	test("--force never empties the subsystems' schema file: the next migration would drop their tables", async () => {
		const cwd = mkTempDir('force-subsystems-schema');
		fs.mkdirSync(path.join(cwd, 'src/generated'), { recursive: true });
		fs.writeFileSync(path.join(cwd, 'src/generated/subsystems-schema.ts'), "export * from '@pattern-stack/jobs/schema';\n");
		const plan = await buildInitPlan(await loadContext({ cwd, skipDetection: true }), { cwd, skipScan: true, force: true });
		expect(plan.entries.find((e) => e.relPath === 'src/generated/subsystems-schema.ts')!.action).toBe('skip');
	});

	test('without --with-tsconfig, skips missing tsconfig with a clear message', async () => {
		const cwd = mkTempDir('notsconfig');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true });
		const ts = plan.entries.find((e) => e.relPath === 'tsconfig.json');
		expect(ts?.action).toBe('skip');
		expect(ts?.reason).toContain('--with-tsconfig');
	});

	test('with --with-tsconfig, creates a new tsconfig if absent', async () => {
		const cwd = mkTempDir('withts');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, {
			cwd,
			withTsconfig: true,
			skipScan: true,
		});
		const ts = plan.entries.find((e) => e.relPath === 'tsconfig.json');
		expect(ts?.action).toBe('create');
		expect(ts?.content).toContain('@shared/*');
	});

	test('merges aliases into an existing tsconfig', async () => {
		const cwd = mkTempDir('mergeTs');
		fs.writeFileSync(
			path.join(cwd, 'tsconfig.json'),
			JSON.stringify({ compilerOptions: { strict: true } })
		);
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true });
		const ts = plan.entries.find((e) => e.relPath === 'tsconfig.json');
		expect(ts?.action).toBe('merge');
		expect(ts?.content).toContain('@shared/*');
	});

	// Frontend consumer deps (ADR-038 FE-4). The `frontend` gate is scanner-
	// detected (apps/frontend/ present → generate.frontend true), so these run
	// WITH scan enabled.
	test('frontend enabled + frontend package.json present → merge entry', async () => {
		const cwd = mkTempDir('fe-deps-merge');
		fs.mkdirSync(path.join(cwd, 'apps', 'frontend'), { recursive: true });
		fs.writeFileSync(
			path.join(cwd, 'apps', 'frontend', 'package.json'),
			JSON.stringify({ name: 'frontend', dependencies: {} }),
		);
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd });
		expect(plan.summary.frontend).toBe(true);
		const pkg = plan.entries.find(
			(e) => e.relPath === 'apps/frontend/package.json',
		);
		expect(pkg?.action).toBe('merge');
		expect(pkg?.content).toContain('@pattern-stack/frontend-patterns');
	});

	test('frontend enabled + no frontend package.json → skip-notice listing deps', async () => {
		const cwd = mkTempDir('fe-deps-notice');
		// apps/frontend/ exists (so the scanner flips frontend on) but no
		// package.json inside it.
		fs.mkdirSync(path.join(cwd, 'apps', 'frontend'), { recursive: true });
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd });
		expect(plan.summary.frontend).toBe(true);
		const pkg = plan.entries.find(
			(e) => e.relPath === 'apps/frontend/package.json',
		);
		expect(pkg?.action).toBe('skip');
		expect(pkg?.reason).toContain('@pattern-stack/frontend-patterns');
	});

	test('the app’s row decides: Hono gets the deps, an app with no HTTP has no frontend to install them for', async () => {
		for (const [http, installed] of [['hono', true], ['none', false]] as const) {
			const cwd = mkTempDir(`fe-deps-${http}`);
			fs.mkdirSync(path.join(cwd, 'apps', 'frontend'), { recursive: true });
			const ctx = await loadContext({ cwd, skipDetection: true });
			const plan = await buildInitPlan(ctx, { cwd, runtimeMode: 'vendored', wiring: 'pattern-stack', http });
			expect(plan.entries.some((e) => e.relPath === 'apps/frontend/package.json')).toBe(installed);
		}
	});

	test('frontend DISABLED (default) → no frontend package.json entry', async () => {
		const cwd = mkTempDir('fe-deps-off');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true });
		expect(plan.summary.frontend).toBe(false);
		const pkg = plan.entries.find((e) =>
			e.relPath.endsWith('apps/frontend/package.json'),
		);
		expect(pkg).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// writePlan — integration with the filesystem
// ---------------------------------------------------------------------------

describe('writePlan', () => {
	test('creates all planned files under the cwd', async () => {
		const cwd = mkTempDir('write');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, {
			cwd,
			withTsconfig: true,
			skipScan: true,
			runtimeMode: 'vendored',
		});
		const result = writePlan(plan);

		// Every scaffolded file should exist
		expect(fs.existsSync(path.join(cwd, 'codegen.config.yaml'))).toBe(true);
		expect(fs.existsSync(path.join(cwd, 'src/shared/database/database.module.ts'))).toBe(true);
		expect(fs.existsSync(path.join(cwd, 'src/shared/constants/tokens.ts'))).toBe(true);
		expect(fs.existsSync(path.join(cwd, 'src/generated/modules.ts'))).toBe(true);
		expect(fs.existsSync(path.join(cwd, 'src/app.module.ts'))).toBe(true);
		expect(fs.existsSync(path.join(cwd, 'src/schema.ts'))).toBe(true);
		expect(fs.existsSync(path.join(cwd, 'entities/README.md'))).toBe(true);
		expect(fs.existsSync(path.join(cwd, 'entities/example.yaml'))).toBe(false);

		expect(result.created.length).toBeGreaterThan(10);
		expect(result.skipped.length).toBe(0);
	});

	test('second writePlan call is a no-op (idempotent)', async () => {
		const cwd = mkTempDir('write2x');

		const ctx1 = await loadContext({ cwd, skipDetection: true });
		const plan1 = await buildInitPlan(ctx1, {
			cwd,
			withTsconfig: true,
			skipScan: true,
			runtimeMode: 'vendored',
		});
		writePlan(plan1);

		const ctx2 = await loadContext({ cwd, skipDetection: true });
		const plan2 = await buildInitPlan(ctx2, {
			cwd,
			withTsconfig: true,
			skipScan: true,
			runtimeMode: 'vendored',
		});
		const result2 = writePlan(plan2);

		// Second invocation should skip every file.
		expect(result2.created.length).toBe(0);
		expect(result2.skipped.length).toBeGreaterThan(10);
	});
});

// ---------------------------------------------------------------------------
// wiring: pattern-stack (PW-4)
// ---------------------------------------------------------------------------

const NEST_IMPORT = /from\s+['"](@nestjs\/[^'"]+|reflect-metadata)['"]|import\s+['"](@nestjs\/[^'"]+|reflect-metadata)['"]/;

describe('project init, wiring: pattern-stack, http: hono (H-1b)', () => {
	test('plans a served main.ts, http.ts and the Hono runtime; the port is a setting', async () => {
		const cwd = mkTempDir('plan-hono');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'vendored', wiring: 'pattern-stack', http: 'hono' });
		const paths = plan.entries.map((e) => e.relPath);
		for (const p of ['src/generated/http.ts', 'src/generated/commands.ts', 'src/shared/http/hono.ts', 'src/shared/commands.ts']) {
			expect(paths).toContain(p);
		}
		const content = (rel: string) => plan.entries.find((e) => e.relPath === rel)!.content!;
		const config = (await import('yaml')).parse(content('codegen.config.yaml'));
		expect(config.target).toEqual({ database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' });
		expect(content('src/main.ts')).toContain("import { serve, type ServerType } from '@hono/node-server';");
		expect(content('src/main.ts')).toContain("const { listenOn, port } = app.system('settings').http;");
		expect(content('src/main.ts')).toContain('serve({ fetch: createApp(app, { listenOn, stopping: stopping.signal }).fetch, hostname: listenOn, port: globalThis.Number(port) }');
		// A stop ends what is held open before it waits for the server to close.
		expect(content('src/main.ts').indexOf('stopping.abort()')).toBeLessThan(content('src/main.ts').indexOf('server.close('));
		// What the start prints: how to let others in, and what a proxy on this machine needs first.
		expect(content('src/main.ts')).toContain('127.0.0.1 is this machine alone (behind a proxy on it, set HTTP_HOSTS to the names requests arrive with), 0.0.0.0 every IPv4 address');
		expect(content('src/generated/settings.ts')).toContain("env: 'PORT'");
		expect(content('.env.example')).toContain('# PORT=3000');
		expect(plan.summary.httpPackages).toEqual(['hono@^4.13.0', '@hono/node-server@1']);
		// A new app has no sign-in, so it doesn't start once an entity has a route: `main.ts` and init's next steps say what to pass.
		for (const says of [content('src/main.ts'), plan.summary.httpSignInStep!]) {
			for (const words of ['once an entity has', 'createApp(app, { listenOn, requester })', 'codegen subsystem install identity', 'CONSUMER-SETUP.md']) expect(says).toContain(words);
		}
	});

	test("init's next steps print the sign-in step", () => {
		const cwd = mkTempDir('steps-hono');
		const args = ['project', 'init', '--runtime', 'vendored', '--wiring', 'pattern-stack', '--http', 'hono', '--yes', '--no-skills', '--cwd', cwd];
		const run = spawnSync('bun', [path.resolve(import.meta.dir, '../../cli/index.ts'), ...args], { encoding: 'utf8' });
		expect([run.status, run.stderr]).toEqual([0, '']);
		expect(run.stdout).toContain('5. Say who is asking: once an entity has a route, the app does not start until createApp knows who is asking');
	}, 60_000);

	test('refuses an --http the existing config does not say, naming --http', async () => {
		const cwd = mkTempDir('plan-http-mismatch');
		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), 'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n');
		const ctx = await loadContext({ cwd, skipDetection: true });
		await expect(buildInitPlan(ctx, { cwd, skipScan: true, http: 'hono' })).rejects.toThrow(/--http hono, but codegen.config.yaml says target.http none/);
	});

	test('without --http, pattern-stack has no HTTP layer: no http.ts, no Hono runtime, no port', async () => {
		const cwd = mkTempDir('plan-no-http');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'vendored', wiring: 'pattern-stack' });
		const paths = plan.entries.map((e) => e.relPath);
		expect(paths).not.toContain('src/generated/http.ts');
		expect(paths).not.toContain('src/shared/http/hono.ts');
		expect(plan.entries.find((e) => e.relPath === '.env.example')!.content).not.toContain('PORT');
		expect(plan.summary.httpPackages).toEqual([]);
		expect(plan.summary.httpSignInStep).toBeNull();
	});
});

describe('project init writes permissions.ts (ACCESS-2a)', () => {
	const FILE = 'src/generated/permissions.ts';
	const permissions = async (cwd: string, options: Partial<Parameters<typeof buildInitPlan>[1]> = {}) => {
		const ctx = await loadContext({ cwd, skipDetection: true });
		return (await buildInitPlan(ctx, { cwd, skipScan: true, ...options })).entries.find((e) => e.relPath === FILE)!;
	};
	const task = 'entity:\n  name: task\n  plural: tasks\n  context: work\nfields:\n  title:\n    type: string\n';

	test("a new project's has the roles of the block init is writing, under either wiring", async () => {
		for (const wiring of ['nest', 'pattern-stack'] as const) {
			const entry = await permissions(mkTempDir(`permissions-${wiring}`), { wiring });
			expect(entry.action).toBe('create');
			expect(entry.content).toContain("export const ROLES = [\n\t'member',\n\t'admin',\n\t'owner',\n\t'system',\n] as const;");
			expect(entry.content).toContain("export const DEFAULT_ROLE: Role | null = 'member';");
			expect(entry.content).toContain('export const PERMISSIONS = [] as const;');
		}
	});

	test("over a project with entities, it is what `entity new` would write, and it is never overwritten", async () => {
		const cwd = mkTempDir('permissions-entities');
		fs.writeFileSync(
			path.join(cwd, 'codegen.config.yaml'),
			'access:\n  roles:\n    reader:\n      about: Reads.\n      grants: [{ entity: task, actions: [read] }]\n',
		);
		fs.mkdirSync(path.join(cwd, 'entities'));
		fs.writeFileSync(path.join(cwd, 'entities/task.yaml'), task);
		expect((await permissions(cwd)).content).toContain("export const ROLE_GRANTS = {\n\treader: {\n\t\t'task.read': ['tenant'],\n\t},\n}");
		// --force writes init's own config, so its grants: `task` is in the context they cover.
		expect((await permissions(cwd, { force: true })).content).toContain("\tsystem: {\n\t\t'task.read': ['tenant'],");
		fs.mkdirSync(path.join(cwd, 'src/generated'), { recursive: true });
		fs.writeFileSync(path.join(cwd, FILE), '// current');
		for (const force of [false, true]) expect((await permissions(cwd, { force })).action).toBe('skip');
	});

	test('a grant that names nothing is said, and left to `entity new`', async () => {
		const cwd = mkTempDir('permissions-wrong');
		fs.writeFileSync(
			path.join(cwd, 'codegen.config.yaml'),
			'access:\n  roles:\n    reader:\n      about: Reads.\n      grants: [{ entity: tsak, actions: [read] }]\n',
		);
		const entry = await permissions(cwd);
		expect(entry.action).toBe('skip');
		expect(entry.reason).toContain('`entity new` writes it once this is fixed');
		expect(entry.reason).toContain("grants on the entity 'tsak', which does not exist");
	});
});

describe('project init, wiring: pattern-stack (PW-4)', () => {
	test('plans the database system, compose.ts, main.ts and an empty composition; no Nest scaffold', async () => {
		const cwd = mkTempDir('plan-pattern-stack');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, runtimeMode: 'vendored', wiring: 'pattern-stack' });
		const paths = plan.entries.map((e) => e.relPath);

		for (const p of [
			'src/database.ts',
			'src/compose.ts',
			'src/main.ts',
			'src/generated/wiring.ts',
			'src/generated/composition.ts',
			'src/generated/openapi.ts',
			'src/generated/openapi-groups.ts',
			'src/generated/schema.ts',
			'src/generated/relations.ts',
			'src/generated/permissions.ts',
			'src/shared/logger.ts',
			'src/shared/errors.ts',
			'src/shared/known-errors.ts',
			'src/shared/access/index.ts',
		]) {
			expect(paths).toContain(p);
		}
		for (const p of [
			'src/app.module.ts',
			'src/shared/database/database.module.ts',
			'src/generated/modules.ts',
			'src/shared/nest-logger.ts',
			'src/shared/nest-error-filter.ts',
			'src/shared/nest-access.module.ts',
			'src/shared/nest-signed-in.guard.ts',
			'src/shared/pipes/zod-validation.pipe.ts',
		]) {
			expect(paths).not.toContain(p);
		}
		const nest = plan.entries.filter((e) => e.content !== undefined && NEST_IMPORT.test(e.content)).map((e) => e.relPath);
		expect(nest).toEqual([]);
		expect(plan.summary.wiring).toBe('pattern-stack');

		const config = (await import('yaml')).parse(plan.entries.find((e) => e.relPath === 'codegen.config.yaml')!.content!);
		expect(config.target).toEqual({ database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'none' });

		// main.ts starts and stops the app compose.ts builds from the database system and the generated MODULES.
		const content = (rel: string) => plan.entries.find((e) => e.relPath === rel)!.content!;
		expect(content('src/main.ts')).toContain("from './compose'");
		expect(content('src/main.ts')).toMatch(/await app\.start\(\)[\s\S]*await app\.stop\(\)/);
		expect(content('src/main.ts')).toMatch(/process\.once\('SIGTERM'/);
		expect(content('src/compose.ts')).toContain("import { MODULES, SYSTEMS } from './generated/composition'");
		expect(content('src/compose.ts')).toContain('systems: [databaseSystem(options.databaseUrl), ...SYSTEMS],');
		// SCHEMA-1: one schema module under every wiring; it exports the subsystems' tables too (`domain_events` once events
		// is installed).
		expect(content('drizzle.config.ts')).toContain("schema: './src/generated/schema.ts',");
		expect(content('src/generated/schema.ts')).toContain("export * from './subsystems-schema';");
		expect(content('src/generated/subsystems-schema.ts')).toContain('export {};');
		// SET-1: the settings system first; the database reads its URL from it; .env.example lists it.
		expect(content('src/generated/composition.ts')).toContain('export const SYSTEMS = [settingsSystem, accessSystem] as const;');
		expect(content('src/generated/settings.ts')).toContain("url: { env: 'DATABASE_URL', secret: true, format: 'string' },");
		expect(content('src/database.ts')).toContain("name: 'database'");
		expect(content('src/database.ts')).toContain("uses: ['settings'],");
		expect(content('src/database.ts')).toContain('connectionString ?? settings.database.url');
		expect(content('.env.example')).toContain('\nDATABASE_URL=\n');
		expect(content('src/generated/composition.ts')).toContain('export const MODULES = [] as const;');
	});

	test('the wiring comes from the existing config when no flag names it', async () => {
		const cwd = mkTempDir('plan-pattern-stack-config');
		fs.writeFileSync(
			path.join(cwd, 'codegen.config.yaml'),
			'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n',
		);
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true });
		expect(plan.summary.wiring).toBe('pattern-stack');
		expect(plan.entries.map((e) => e.relPath)).toContain('src/compose.ts');
		expect(plan.entries.map((e) => e.relPath)).not.toContain('src/app.module.ts');
	});

	test('tsconfig: a new one and a merged one get no decorator flags', async () => {
		const cwd = mkTempDir('plan-pattern-stack-tsconfig');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, withTsconfig: true, wiring: 'pattern-stack' });
		const tsconfig = plan.entries.find((e) => e.relPath === 'tsconfig.json')!.content!;
		expect(tsconfig).not.toContain('Decorator');
		expect(JSON.parse(tsconfig).compilerOptions.paths['@shared/*']).toBeDefined();

		const merged = mergeTsconfig('{ "compilerOptions": {} }', projectLayout(cwd, null), false);
		expect(merged.added).not.toContain('experimentalDecorators');
		expect(merged.content).not.toContain('Decorator');
	});

	test('a second run, even with --force, writes nothing new and keeps database.ts, compose.ts and main.ts as the project left them', async () => {
		const cwd = mkTempDir('write-pattern-stack');
		const opts = { cwd, skipScan: true, withTsconfig: true, runtimeMode: 'vendored', wiring: 'pattern-stack' } as const;
		writePlan(await buildInitPlan(await loadContext({ cwd, skipDetection: true }), opts));
		fs.writeFileSync(path.join(cwd, 'src/main.ts'), '// mine\n');
		fs.writeFileSync(path.join(cwd, 'src/database.ts'), '// my pool\n');
		const second = writePlan(await buildInitPlan(await loadContext({ cwd, skipDetection: true }), { ...opts, force: true }));
		expect(second.created).toEqual([]);
		expect(fs.readFileSync(path.join(cwd, 'src/main.ts'), 'utf8')).toBe('// mine\n');
		expect(fs.readFileSync(path.join(cwd, 'src/database.ts'), 'utf8')).toBe('// my pool\n');
		expect(second.skipped.map((e) => e.relPath)).toEqual(
			expect.arrayContaining(['src/main.ts', 'src/compose.ts', 'src/database.ts']),
		);
	});
});

describe('project init, wiring: pattern-stack — refusals and what it never overwrites (PW-4)', () => {
	const PS_CONFIG = 'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: none\n';

	test('--wiring other than the existing config says is refused without --force', async () => {
		const cwd = mkTempDir('refuse-wiring');
		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), 'runtime: package\n');
		const ctx = await loadContext({ cwd, skipDetection: true });
		await expect(buildInitPlan(ctx, { cwd, skipScan: true, wiring: 'pattern-stack' })).rejects.toThrow(
			/codegen.config.yaml says target.wiring nest/,
		);
		await expect(buildInitPlan(ctx, { cwd, skipScan: true, wiring: 'pattern-stack' })).rejects.toBeInstanceOf(InitRefusal);
		// --force rewrites the config, so the two agree.
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, wiring: 'pattern-stack', force: true });
		expect(plan.entries.find((e) => e.relPath === 'codegen.config.yaml')!.content).toContain('wiring: pattern-stack');
	});

	test('pattern-stack over a SQLite target never reaches init: the config schema refuses it', async () => {
		const cwd = mkTempDir('refuse-sqlite');
		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), PS_CONFIG.replace('postgres', 'sqlite'));
		await expect(loadContext({ cwd, skipDetection: true })).rejects.toThrow(/wiring: pattern-stack needs a pair/);
	});

	test('a created file carries no skip reason', async () => {
		const cwd = mkTempDir('reason');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, wiring: 'pattern-stack' });
		const compose = plan.entries.find((e) => e.relPath === 'src/compose.ts')!;
		expect(compose).toMatchObject({ action: 'create', reason: undefined });
	});

	test('--force never empties a composition that is already there', async () => {
		const cwd = mkTempDir('force-composition');
		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), PS_CONFIG);
		fs.mkdirSync(path.join(cwd, 'src/generated'), { recursive: true });
		fs.writeFileSync(path.join(cwd, 'src/generated/composition.ts'), 'export const MODULES = [crmModule] as const;\n');
		const ctx = await loadContext({ cwd, skipDetection: true });
		const plan = await buildInitPlan(ctx, { cwd, skipScan: true, force: true });
		expect(plan.entries.find((e) => e.relPath === 'src/generated/composition.ts')!.action).toBe('skip');
	});

	test('project update removes vendored Nest files under pattern-stack, and keeps them under nest', async () => {
		const cwd = mkTempDir('update-nest-files');
		const nestFile = path.join(cwd, 'src/shared/nest-logger.ts');
		fs.mkdirSync(path.dirname(nestFile), { recursive: true });
		fs.writeFileSync(nestFile, "import { Logger } from '@nestjs/common';\n");

		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), 'runtime: vendored\n');
		const nest = syncVendoredRuntime(await loadContext({ cwd, skipDetection: true }), false);
		expect(nest.find((c) => c.path === 'src/shared/nest-logger.ts')?.action).toBe('updated');

		fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), `runtime: vendored\n${PS_CONFIG}`);
		const ctx = await loadContext({ cwd, skipDetection: true });
		expect(syncVendoredRuntime(ctx, false).find((c) => c.path === 'src/shared/nest-logger.ts')?.action).toBe('removed');
		expect(fs.existsSync(nestFile)).toBe(true);
		syncVendoredRuntime(ctx, true);
		expect(fs.existsSync(nestFile)).toBe(false);
	});
});

describe('vendoredRuntimeFiles', () => {
	const RUNTIME_DIR = path.resolve(import.meta.dir, '../../../runtime');
	test('a file is flagged `nest` exactly when it imports @nestjs or reflect-metadata', () => {
		for (const v of VENDORED_RUNTIME_FILES) {
			expect({ file: v.runtime, nest: NEST_IMPORT.test(loadRuntimeFile(v.runtime)) }).toEqual({ file: v.runtime, nest: !vendoredRuntimeFiles('pattern-stack', HTTP_LAYERS.hono, { waysIn: WAYS_IN_NAMES, sync: SYNC_LAYERS.hono, connect: HTTP_LAYERS.hono.connect }).includes(v) });
		}
	});

	test('pattern-stack drops the Nest files; nest keeps the whole closure', () => {
		// SET-1: the settings loader is every project's: the database file and drizzle.config.ts read the URL through it.
		expect(vendoredRuntimeFiles('nest').map((v) => v.runtime)).toContain('settings.ts');
		expect(otherWiringVendoredFiles('nest').map((v) => v.runtime)).toEqual(['commands.ts', 'http/hono.ts', 'http/api-page.ts', 'http/connect.ts', 'trpc.ts', 'mcp.ts', ...SYNC_LAYERS.hono.runtimeFiles, 'sync/nest.ts']);
		expect(vendoredRuntimeFiles('pattern-stack').map((v) => v.runtime)).toContain('settings.ts');
		const plain = vendoredRuntimeFiles('pattern-stack').map((v) => v.runtime);
		expect(plain).not.toContain('nest-logger.ts');
		expect(plain).not.toContain('nest-database-steps.ts');
		expect(plain).toContain('database-steps.ts');
		expect(plain).toContain('logger.ts');
		// HTTP-1: what a request may hold is every project's; the guard that asks it before Nest's pipes is Nest's.
		expect(plain).toContain('http/request.ts');
		expect(plain).not.toContain('http/json-body.guard.ts');
		// And so is the guard every generated controller carries (a request from nobody is a 401).
		expect(plain).not.toContain('nest-signed-in.guard.ts');
		// WAYS-1: the requester port, identity installed or not (the commands' refusals read it).
		expect(plain).toContain('requester.ts');
		// H-1b: and the Hono runtime, which comes only with its layer.
		expect(plain).not.toContain('http/hono.ts');
		// TRPC-1: and the tRPC view, only with `generate.trpc`.
		expect(plain).not.toContain('trpc.ts');
		expect(plain.length).toBe(VENDORED_RUNTIME_FILES.length - 12 - SYNC_LAYERS.hono.runtimeFiles.length - 1);
		// SYNC-2: the feeds' files come only with feeds, each target's with its own routes.
		expect(plain.filter((f) => f.startsWith('sync/'))).toEqual(['sync/setting-checks.ts', 'sync/feed-rule.ts']);
		expect(vendoredRuntimeFiles('nest').map((v) => v.runtime).filter((f) => f.startsWith('sync/'))).toEqual(['sync/setting-checks.ts', 'sync/feed-rule.ts']);
		const added = (own: string[], withFeeds: string[]) => withFeeds.filter((f) => !own.includes(f));
		const nestFeeds = vendoredRuntimeFiles('nest', null, { sync: SYNC_LAYERS.nest }).map((v) => v.runtime);
		expect(added(vendoredRuntimeFiles('nest').map((v) => v.runtime), nestFeeds)).toEqual([...SYNC_LAYERS.nest.runtimeFiles]);
		const hono = vendoredRuntimeFiles('pattern-stack', HTTP_LAYERS.hono).map((v) => v.runtime);
		expect(added(hono, vendoredRuntimeFiles('pattern-stack', HTTP_LAYERS.hono, { sync: SYNC_LAYERS.hono }).map((v) => v.runtime))).toEqual([...SYNC_LAYERS.hono.runtimeFiles]);
		expect(hono).toContain('http/hono.ts');
		expect(hono).toContain('http/api-page.ts');
		expect(hono.length).toBe(plain.length + 2);
		const trpc = vendoredRuntimeFiles('pattern-stack', HTTP_LAYERS.hono, { waysIn: ['rest', 'trpc'] }).map((v) => v.runtime);
		expect(trpc.filter((f) => !hono.includes(f))).toEqual(['trpc.ts']);
		// MCP-1: and the MCP view with `generate.mcp`.
		const mcp = vendoredRuntimeFiles('pattern-stack', HTTP_LAYERS.hono, { waysIn: ['rest', 'mcp'] }).map((v) => v.runtime);
		expect(mcp.filter((f) => !hono.includes(f))).toEqual(['mcp.ts']);
		// Turned off again, both are another way in's files, which `project update` removes.
		expect(otherWiringVendoredFiles('pattern-stack', HTTP_LAYERS.hono, { waysIn: ['rest'] }).map((v) => v.runtime)).toEqual(expect.arrayContaining(['trpc.ts']));
	});

	test('each closure is whole: what a vendored file imports beside it is vendored there', () => {
		for (const files of [
			vendoredRuntimeFiles('nest'),
			vendoredRuntimeFiles('nest', null, { sync: SYNC_LAYERS.nest }),
			vendoredRuntimeFiles('pattern-stack', HTTP_LAYERS.hono),
			vendoredRuntimeFiles('pattern-stack', HTTP_LAYERS.hono, { sync: SYNC_LAYERS.hono }),
			vendoredRuntimeFiles('pattern-stack', HTTP_LAYERS.hono, { connect: HTTP_LAYERS.hono.connect }),
			vendoredRuntimeFiles('pattern-stack', HTTP_LAYERS.hono, { waysIn: WAYS_IN_NAMES }),
		]) {
			const targets = new Set(files.map((v) => v.target));
			for (const v of files) {
				for (const { fileName } of ts.preProcessFile(loadRuntimeFile(v.runtime), true, true).importedFiles) {
					if (!fileName.startsWith('.')) continue;
					const at = path.posix.join(path.posix.dirname(v.target), fileName);
					const installed = at.startsWith('subsystems/') && (fs.existsSync(path.join(RUNTIME_DIR, `${at}.ts`)) || fs.existsSync(path.join(RUNTIME_DIR, `${at}/index.ts`)));
					const found = installed || targets.has(`${at}.ts`) || targets.has(`${at}/index.ts`);
					expect({ file: v.target, imports: fileName, found }).toEqual({ file: v.target, imports: fileName, found: true });
				}
			}
		}
		// SYNC-0: Electric's printer reaches an app under either wiring, whether anything syncs or not.
		for (const wiring of ['nest', 'pattern-stack'] as const) {
			expect(vendoredRuntimeFiles(wiring).map((v) => v.target)).toContain('sync/feed-rule.ts');
		}
	});
});
