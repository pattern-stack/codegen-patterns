#!/usr/bin/env bun
/**
 * Integration-compile smoke — `tsc --noEmit` the emitted `src/integrations/**`
 * tree end-to-end.
 *
 * WHY THIS EXISTS
 * ---------------
 * The emission tests under `test/integration-emit/` only assert the *string
 * content* of generated files — they never compile them. And `test/smoke/`
 * scaffolds + generates + `tsc`s a project but NEVER includes an integration
 * surface (no providers). So nothing in CI ever ran `tsc` against the emitted
 * `src/integrations/**` tree. That gap let two real bugs ship-to-branch,
 * invisible to every existing test:
 *
 *   1. A TS2420 port-contract break (a generated adapter no longer satisfied
 *      its surface port interface).
 *   2. A 24-error barrel-export gap — the generated per-entity sink/assembly
 *      modules import `IIntegrationSink` / `ExecuteIntegrationUseCase` /
 *      `INTEGRATION_CHANGE_SOURCE` / `INTEGRATION_SINK` from
 *      `@pattern-stack/codegen/subsystems`, which the runtime barrel didn't
 *      forward (TS2305).
 *
 * Both were caught only by manually compiling generated output. This test
 * closes that gap permanently.
 *
 * WHAT IT DOES
 * ------------
 *   1. Create a fresh tmp project (`bun init` + pinned peer deps).
 *   2. Link the 4 surface packages + `codegen` from the repo's node_modules so
 *      the temp project resolves the same workspace `just install` provides.
 *   3. `codegen project init --yes --with-tsconfig`.
 *   4. Rewrite the temp tsconfig to compile the emitted tree against the
 *      IN-REPO runtime + surface SOURCES — that's the contract under test.
 *      The R-series / assembly types live in the branch's runtime barrel, not
 *      yet in the published `@pattern-stack/codegen`, so we validate the
 *      branch's emitter against the branch's runtime, not a stale dist.
 *   5. Copy the checked-in `integration-patterns` entities + providers and the
 *      author-owned provider client + OAuth stubs (consumer-owned, not codegen).
 *   6. `codegen entity new --all --force` TWICE (two-pass: seed cross-entity
 *      refs, then emit the full integration tree).
 *   7. `bunx tsc --noEmit` and FAIL on ANY diagnostic located in the generated
 *      project.
 *
 * SCOPE OF THE FAILURE CHECK
 * --------------------------
 * Every `tsc` diagnostic located in the generated project fails this gate —
 * there is no per-directory carve-out. There used to be one: only
 * `src/integrations/**` and `src/jobs/**` failed, and everything else was
 * PRINTED as "out of scope — not failing". Its stated justification was two
 * `bus.ts` errors that DRZ-2 (#584) fixed at the root (#575), and what it
 * actually did in the meantime was let #604 — six real, non-compiling
 * generated files — sit visible and un-gated for months. A carve-out that
 * prints a defect and passes anyway is the same failure as a filter, one step
 * further out (charter I9). Scoping now comes from the shared
 * `test/smoke/_consumer-errors.ts`, the same helper the other three smokes
 * use: a diagnostic is dropped only when its LOCATION is outside the generated
 * project or in `node_modules` — never by message, never by directory.
 *
 * This harness compiles the emitted tree against the IN-REPO runtime + surface
 * sources (step 4), so `tsc` can report an absolute location inside this repo;
 * `tmpDir` is passed to the helper so those are recognised as outside the
 * project. They are `bun run typecheck`'s subject, which `just test-all` runs.
 *
 * Set KEEP_SMOKE_DIR=1 to preserve the tmp project for inspection.
 */

import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grantEverything } from '../_grant-everything';
import { tscGateErrors } from '../smoke/_consumer-errors';
import { addJobsPackage } from '../smoke/_package-runtime';
import { DRIZZLE_KIT, DRIZZLE_ORM } from '../../src/config/drizzle-version';
import { runCommand } from '../smoke/_run-command';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI_PATH = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');
const FIXTURE_ROOT = path.join(
	REPO_ROOT,
	'test/fixtures/integration-patterns/definitions',
);
const STUBS_ROOT = path.join(REPO_ROOT, 'test/smoke-integration/stubs');
const RUNTIME_BARREL = path.join(REPO_ROOT, 'runtime/subsystems/index.ts');
const RUNTIME_SUBSYSTEMS = path.join(REPO_ROOT, 'runtime/subsystems');
const RUNTIME_ROOT = path.join(REPO_ROOT, 'runtime');

const KEEP = process.env.KEEP_SMOKE_DIR === '1';

// Surface packages linked by `just install` (node_modules/@pattern-stack/*).
const SURFACE_PACKAGES = ['crm', 'mail', 'calendar', 'transcript'] as const;
// Providers whose author-owned client + OAuth stubs ship under stubs/.
const PROVIDER_STUBS = ['google', 'salesforce'] as const;

// Pinned peer deps — version drift would undermine the harness. Mirrors
// test/smoke/run-smoke.ts; drizzle pinned exactly to the repo's devDep
// prerelease (charter §8).
const RUNTIME_DEPS = [
	'@nestjs/common@10',
	'@nestjs/core@10',
	'@nestjs/platform-express@10',
	'@nestjs/swagger@7',
	DRIZZLE_ORM,
	'reflect-metadata@0.2',
	'pg@8',
	'zod@4',
];
const DEV_DEPS = ['typescript@5', DRIZZLE_KIT, '@types/bun', '@types/node', '@types/pg@8'];

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

const t0 = Date.now();
function elapsed(): string {
	const s = ((Date.now() - t0) / 1000).toFixed(1);
	return `[+${s.padStart(5)}s]`;
}
function log(msg: string): void {
	console.log(`${elapsed()} ${msg}`);
}
function logError(msg: string): void {
	console.error(`${elapsed()} [FAIL] ${msg}`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function run(cmd: string, cwd: string): void {
	log(`$ ${cmd}`);
	runCommand(cmd, { cwd, stdio: 'inherit', env: { ...process.env } });
}

function runSilent(cmd: string, cwd: string): { code: number | null; out: string } {
	const parts = cmd.split(' ');
	const r = spawnSync(parts[0], parts.slice(1), { cwd, encoding: 'utf-8' });
	// `null` (killed / never started) is kept, never mapped to success (#688).
	return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

function copyDir(src: string, dst: string): void {
	fs.mkdirSync(dst, { recursive: true });
	for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
		const s = path.join(src, entry.name);
		const d = path.join(dst, entry.name);
		if (entry.isDirectory()) copyDir(s, d);
		else fs.copyFileSync(s, d);
	}
}

function cleanup(dir: string): void {
	if (KEEP) {
		log(`keeping tmp dir (KEEP_SMOKE_DIR=1): ${dir}`);
		return;
	}
	try {
		fs.rmSync(dir, { recursive: true, force: true });
		log(`cleaned up ${dir}`);
	} catch (err: unknown) {
		logError(`cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/**
 * Resolve the source entry for a workspace package linked under the repo's
 * node_modules. `just install` symlinks node_modules/@pattern-stack/* to the
 * workspace; we point tsc at the package's `src/index.ts` so the emitted tree
 * compiles against the in-repo surface SOURCES (CI-deterministic — no ad-hoc
 * symlinks, no dependence on a built dist/).
 */
function surfaceSrcEntry(surface: string): string {
	const entry = path.join(
		REPO_ROOT,
		`node_modules/@pattern-stack/codegen-${surface}/src/index.ts`,
	);
	if (!fs.existsSync(entry)) {
		throw new Error(
			`surface package source missing: ${entry}\n` +
				`Run \`just install\` to link node_modules/@pattern-stack/codegen-${surface}.`,
		);
	}
	return entry;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
	// Preflight: the 4 surface workspace packages must be linked. `just install`
	// (bun workspaces) guarantees these on a clean CI runner. We do NOT require
	// node_modules/@pattern-stack/codegen — that's a dev-machine global link and
	// the emitted tree never resolves through it: `@pattern-stack/codegen/...`
	// specifiers are aliased to the in-repo runtime via tsconfig paths below.
	const psRoot = path.join(REPO_ROOT, 'node_modules/@pattern-stack');
	for (const pkg of SURFACE_PACKAGES.map((s) => `codegen-${s}`)) {
		if (!fs.existsSync(path.join(psRoot, pkg))) {
			logError(
				`node_modules/@pattern-stack/${pkg} not linked — run \`just install\` first.`,
			);
			return 1;
		}
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-integ-tsc-'));
	log(`tmp dir: ${tmpDir}`);

	let exitCode = 0;

	try {
		// 1. Fresh project + pinned deps.
		run('bun init -y', tmpDir);
		run(`bun add ${RUNTIME_DEPS.join(' ')}`, tmpDir);
		run(`bun add -D ${DEV_DEPS.join(' ')}`, tmpDir);
		// JOBS-3: the fixture's YAML jobs emit `@pattern-stack/jobs` code.
		addJobsPackage(tmpDir, run);

		// 2. Link the 4 surface workspace packages + codegen into the temp project
		//    so bare `@pattern-stack/*` specifiers resolve at the node level. tsc
		//    reads the SOURCES via tsconfig paths (below) — these links are belt-
		//    and-braces for any node-side resolution.
		//
		//    `codegen` links to the REPO ROOT (which IS the @pattern-stack/codegen
		//    package — see root package.json `name`), not to the dev-machine global
		//    link, so this reproduces on a clean CI runner.
		const tmpPs = path.join(tmpDir, 'node_modules/@pattern-stack');
		fs.mkdirSync(tmpPs, { recursive: true });
		fs.symlinkSync(REPO_ROOT, path.join(tmpPs, 'codegen'));
		for (const surface of SURFACE_PACKAGES) {
			const pkg = `codegen-${surface}`;
			// realpathSync resolves the repo's workspace symlink to its concrete
			// dir so the temp link is absolute + stable.
			fs.symlinkSync(
				fs.realpathSync(path.join(psRoot, pkg)),
				path.join(tmpPs, pkg),
			);
		}

		// 3. project init (writes codegen.config.yaml + a tsconfig with aliases).
		run(`bun ${CLI_PATH} project init --yes --with-tsconfig`, tmpDir);

		// 4. Rewrite tsconfig: compile the emitted tree against the IN-REPO runtime
		//    + surface SOURCES (the contract under test).
		const tsconfigPath = path.join(tmpDir, 'tsconfig.json');
		const tsconfig = JSON.parse(
			fs.readFileSync(tsconfigPath, 'utf-8').replace(/\/\/.*$/gm, ''),
		);
		tsconfig.compilerOptions ??= {};
		tsconfig.compilerOptions.paths ??= {};
		const paths = tsconfig.compilerOptions.paths;
		paths['@app/*'] = ['./src/*'];
		// The R-series + assembly types live in the LOCAL runtime barrel on this
		// branch, not yet in the published @pattern-stack/codegen. Validate the
		// branch's emitter against the branch's runtime.
		paths['@pattern-stack/codegen/subsystems'] = [RUNTIME_BARREL];
		paths['@pattern-stack/codegen/subsystems/*'] = [`${RUNTIME_SUBSYSTEMS}/*`];
		// ADR-037: `project init` now defaults to `runtime: package`, so the
		// emitted ENTITY tree imports runtime base-classes/types/constants from
		// `@pattern-stack/codegen/runtime/*` (not the vendored `@shared/*`). Alias
		// it to the in-repo runtime SOURCES so the whole generated tree — entities
		// included — compiles in package mode, the contract under test.
		paths['@pattern-stack/codegen/runtime/*'] = [`${RUNTIME_ROOT}/*`];
		// ONE @nestjs identity. Mapping the runtime + surfaces at repo sources
		// builds a single program out of two trees, and each half resolved
		// `@nestjs/common` from its own `node_modules` — so the tmp project's
		// `INestApplication` was not assignable to the repo's, and
		// `SwaggerModule.createDocument(app)` in the emitted `main.ts` failed TS2345.
		// Same failure mode GATE-1 (#599) fixed for `test/scaffold`: two physical
		// copies of one package break type identity (and, at runtime, `instanceof`).
		// `paths` are consulted for every non-relative specifier in the program,
		// including from the repo-source files, so this unifies both halves. This
		// is a resolution fix for an artifact of THIS harness — a real consumer
		// installs one copy, which `just test-post-publish` gates.
		paths['@nestjs/*'] = [path.join(tmpDir, 'node_modules/@nestjs/*')];
		// drizzle-orm likewise: the repo's install resolves the workspace's @opentelemetry/api (the jobs package's
		// dependency, JOBS-3) as an optional peer, so it is a different peer variant from the project's.
		paths['drizzle-orm'] = [path.join(tmpDir, 'node_modules/drizzle-orm')];
		paths['drizzle-orm/*'] = [path.join(tmpDir, 'node_modules/drizzle-orm/*')];
		// Surface packages are installed source-only (no built dist/).
		for (const surface of SURFACE_PACKAGES) {
			paths[`@pattern-stack/codegen-${surface}`] = [surfaceSrcEntry(surface)];
		}
		fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2));

		// 5. config: ensure paths.providers points at the copied providers dir.
		const cfgPath = path.join(tmpDir, 'codegen.config.yaml');
		let cfg = fs.readFileSync(cfgPath, 'utf-8');
		if (!/^paths:/m.test(cfg)) cfg = `paths:\n${cfg}`;
		if (!/providers:/.test(cfg)) {
			cfg = cfg.replace(/^paths:\n/m, 'paths:\n  providers: definitions/providers\n');
		}
		fs.writeFileSync(cfgPath, cfg);

		// 6. Copy entities + providers.
		const entitiesDir = path.join(tmpDir, 'entities');
		fs.mkdirSync(entitiesDir, { recursive: true });
		copyDir(path.join(FIXTURE_ROOT, 'entities'), entitiesDir);
		copyDir(
			path.join(FIXTURE_ROOT, 'providers'),
			path.join(tmpDir, 'definitions/providers'),
		);
		// Jobs definitions (RFC-0005 #7) — copied into the default `definitions/jobs/`
		// so the jobs emitter runs and its src/jobs/** handler tree gets tsc-compiled.
		const jobsFixtureDir = path.join(FIXTURE_ROOT, 'jobs');
		if (fs.existsSync(jobsFixtureDir)) {
			copyDir(jobsFixtureDir, path.join(tmpDir, 'definitions/jobs'));
		}

		// 7. Author-owned provider client + OAuth stubs (consumer-owned, committed
		//    under stubs/ — not codegen's job to emit).
		for (const provider of PROVIDER_STUBS) {
			copyDir(
				path.join(STUBS_ROOT, provider),
				path.join(tmpDir, 'src/integrations/providers', provider),
			);
		}

		// 7a. A job definition's handler base types its arms' `read:` leaves
		//     against the integration subsystem, so `entity new` refuses to run
		//     until it is installed (#745) — the step a real consumer takes.
		run(`bun ${CLI_PATH} subsystem install integration`, tmpDir);

		// 8. Generate twice (two-pass: seed cross-entity refs, then the full
		//    integration tree).
		grantEverything(tmpDir);
		run(`bun ${CLI_PATH} entity new --all --force`, tmpDir);
		run(`bun ${CLI_PATH} entity new --all --force`, tmpDir);

		// Sanity: the integration tree must actually have been emitted, else a
		// silent "no providers detected" regression would make this test pass
		// vacuously.
		const integRoot = path.join(tmpDir, 'src/integrations');
		const integFiles = fs.existsSync(integRoot)
			? execSync(`find src/integrations -type f -name '*.ts'`, { cwd: tmpDir })
					.toString()
					.split('\n')
					.filter(Boolean)
			: [];
		// Subtract the author-owned stubs (4 files) — require generated files too.
		const generatedCount = integFiles.filter(
			(f) => !/integrations\/providers\/(google|salesforce)\/(google|salesforce)(\.client|-oauth\.strategy)\.ts$/.test(f),
		).length;
		log(`src/integrations: ${integFiles.length} .ts files (${generatedCount} generated)`);
		if (generatedCount === 0) {
			throw new Error(
				'no generated files under src/integrations/** — emission did not run ' +
					'(providers not detected?). This test would pass vacuously.',
			);
		}

		// 9. tsc --noEmit over the WHOLE generated project. No carve-out.
		log('running bunx tsc --noEmit --skipLibCheck');
		const tsc = runSilent('bunx tsc --noEmit --skipLibCheck', tmpDir);

		// `runSilent` folds stderr into `out`: a config or crash diagnostic goes to
		// stderr, and reading only stdout would pass the gate on a tsc that never
		// compiled anything. The exit status is read too, so a tsc that fails
		// without printing `error TS` fails the gate (#688).
		const errors = tscGateErrors({ code: tsc.code, output: tsc.out }, tmpDir);
		if (errors.length > 0) {
			logError(
				`${errors.length} tsc error(s) in the generated project (it did NOT compile):`,
			);
			for (const l of errors) console.error(l);
			exitCode = 1;
		} else {
			log(
				'tsc OK — the generated project compiles clean against in-repo runtime + surfaces',
			);
		}

		// RFC-0005 #9 — the emitted jobs handler tree must compile too.
		const jobsRoot = path.join(tmpDir, 'src/jobs');
		const jobFiles = fs.existsSync(jobsRoot)
			? execSync(`find src/jobs -type f -name '*.ts'`, { cwd: tmpDir })
					.toString()
					.split('\n')
					.filter(Boolean)
			: [];
		log(`src/jobs: ${jobFiles.length} .ts files`);
		if (fs.existsSync(jobsFixtureDir) && jobFiles.length === 0) {
			throw new Error(
				'no files under src/jobs/** — the jobs emitter did not run despite a ' +
					'definitions/jobs/ fixture being present. This test would pass vacuously.',
			);
		}
		// No separate jobs error check any more — step 9 already fails on every
		// diagnostic in the project, this tree included. The vacuity guard above
		// is the part that still has to be here: it is what stops the gate
		// passing green because the emitter produced nothing to compile.
	} catch (err: unknown) {
		logError(err instanceof Error ? err.message : String(err));
		exitCode = 1;
	} finally {
		cleanup(tmpDir);
	}

	log(exitCode === 0 ? 'smoke-integration PASS' : 'smoke-integration FAIL');
	return exitCode;
}

/**
 * The pattern-stack leg (S-3): the same fixture under `target.wiring: pattern-stack`, with no Nest installed.
 * Installs events (message declares `emit_changes`) and integration, generates, and asserts:
 *   - no generated file imports @nestjs, and no Nest integration file was written (modules, tokens, assemblies);
 *   - the provider and adapters systems, the factories, the integrations module and the sinks exist;
 *   - `tsc` over the whole project, scoped by location only (as the Nest leg);
 *   - `main.ts` composes every system and the integrations module, starts and stops (no database: the pool
 *     connects on first use), and a usage file reads a run by its key, so the module's API is checked as code uses it.
 */
async function patternStackLeg(): Promise<number> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-integ-tsc-ps-'));
	log(`tmp dir (pattern-stack): ${tmpDir}`);
	let exitCode = 0;
	try {
		run('bun run build', path.join(REPO_ROOT, 'packages', 'wiring'));
		run('bun init -y', tmpDir);
		run(
			`bun add ${DRIZZLE_ORM} pg@8 zod@4 @pattern-stack/wiring@file:${path.join(REPO_ROOT, 'packages', 'wiring')}`,
			tmpDir,
		);
		run(`bun add -D ${DEV_DEPS.join(' ')}`, tmpDir);
		const tmpPs = path.join(tmpDir, 'node_modules/@pattern-stack');
		fs.mkdirSync(tmpPs, { recursive: true });
		fs.symlinkSync(REPO_ROOT, path.join(tmpPs, 'codegen'));
		const psRoot = path.join(REPO_ROOT, 'node_modules/@pattern-stack');
		for (const surface of SURFACE_PACKAGES) {
			fs.symlinkSync(fs.realpathSync(path.join(psRoot, `codegen-${surface}`)), path.join(tmpPs, `codegen-${surface}`));
		}
		run(`bun ${CLI_PATH} project init --yes --with-tsconfig --wiring pattern-stack`, tmpDir);

		const tsconfigPath = path.join(tmpDir, 'tsconfig.json');
		const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf-8').replace(/\/\/.*$/gm, ''));
		tsconfig.compilerOptions ??= {};
		tsconfig.compilerOptions.paths ??= {};
		const paths = tsconfig.compilerOptions.paths;
		paths['@app/*'] = ['./src/*'];
		paths['@pattern-stack/codegen/runtime/*'] = [`${RUNTIME_ROOT}/*`];
		// The surface packages import their port's types from here: the branch's, as in the Nest leg.
		paths['@pattern-stack/codegen/subsystems'] = [RUNTIME_BARREL];
		for (const surface of SURFACE_PACKAGES) paths[`@pattern-stack/codegen-${surface}`] = [surfaceSrcEntry(surface)];
		// One drizzle-orm identity, as in the Nest leg: the runtime (reached in the repo) resolves the workspace's
		// drizzle-orm, a different peer variant (the jobs package's @opentelemetry/api, JOBS-3) from the project's.
		paths['drizzle-orm'] = [path.join(tmpDir, 'node_modules/drizzle-orm')];
		paths['drizzle-orm/*'] = [path.join(tmpDir, 'node_modules/drizzle-orm/*')];
		fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2));

		const cfgPath = path.join(tmpDir, 'codegen.config.yaml');
		let cfg = fs.readFileSync(cfgPath, 'utf-8');
		if (!/^paths:/m.test(cfg)) cfg = `paths:\n${cfg}`;
		if (!/providers:/.test(cfg)) cfg = cfg.replace(/^paths:\n/m, 'paths:\n  providers: definitions/providers\n');
		fs.writeFileSync(cfgPath, cfg);

		copyDir(path.join(FIXTURE_ROOT, 'entities'), path.join(tmpDir, 'entities'));
		copyDir(path.join(FIXTURE_ROOT, 'providers'), path.join(tmpDir, 'definitions/providers'));
		for (const provider of PROVIDER_STUBS) {
			copyDir(path.join(STUBS_ROOT, '..', 'stubs-pattern-stack', provider), path.join(tmpDir, 'src/integrations/providers', provider));
		}

		run(`bun ${CLI_PATH} subsystem install events`, tmpDir);
		run(`bun ${CLI_PATH} subsystem install integration`, tmpDir);
		grantEverything(tmpDir);
		run(`bun ${CLI_PATH} entity new --all --force`, tmpDir);
		fs.copyFileSync(path.join(import.meta.dirname, 'pattern-stack-usage.ts'), path.join(tmpDir, 'src', 'integrations-usage.ts'));

		const files = execSync(`find src -type f -name '*.ts'`, { cwd: tmpDir }).toString().split('\n').filter(Boolean);
		const nest = files.filter((f) => /from\s+['"](@nestjs\/|reflect-metadata)/.test(fs.readFileSync(path.join(tmpDir, f), 'utf8')));
		if (nest.length > 0) throw new Error(`files import @nestjs or reflect-metadata:\n  ${nest.join('\n  ')}`);
		const nestShaped = files.filter((f) => f.startsWith('src/integrations/') && /\.(module|tokens)\.ts$/.test(f));
		if (nestShaped.length > 0) throw new Error(`Nest integration files under pattern-stack:\n  ${nestShaped.join('\n  ')}`);
		for (const f of [
			'src/integrations/module.ts',
			'src/integrations/providers/salesforce/salesforce.provider.ts',
			'src/integrations/providers/salesforce/salesforce.provider.factory.ts',
			'src/integrations/providers/google/google.provider.ts',
			'src/integrations/crm/crm-adapters.system.ts',
			'src/integrations/calendar/calendar-adapters.system.ts',
			'src/integrations/crm/adapters/salesforce/salesforce-crm.adapter.ts',
			'src/integrations/crm/sinks/contact.sink.ts',
			'src/integrations/crm/sinks/message.change-emitter.ts',
		]) {
			if (!files.includes(f)) throw new Error(`expected ${f}`);
		}
		log(`src: ${files.length} .ts files; no @nestjs; the systems, factories, integrations module and sinks are there`);

		log('running bunx tsc --noEmit --skipLibCheck');
		const tsc = runSilent('bunx tsc --noEmit --skipLibCheck', tmpDir);
		const errors = tscGateErrors({ code: tsc.code, output: tsc.out }, tmpDir);
		if (errors.length > 0) {
			logError(`${errors.length} tsc error(s) in the pattern-stack project:`);
			for (const l of errors) console.error(l);
			exitCode = 1;
		} else {
			log('tsc OK — the pattern-stack integration tree compiles with no @nestjs');
		}

		// SET-1: the settings, from the YAML alone. Salesforce declares client_id and client_secret, and every project its
		// database (none has a default): the check names them, and passes once they are set; compose fails once, naming
		// them all, and composes once they are set. `.env.example` and `settings.ts` carry them.
		const cleanEnv = Object.fromEntries(
			Object.entries(process.env).filter(([k]) => !k.startsWith('SALESFORCE_') && k !== 'DATABASE_URL'),
		);
		const SET = {
			...cleanEnv,
			DATABASE_URL: 'postgresql://stub:stub@127.0.0.1:1/stub',
			SALESFORCE_CLIENT_ID: 'smoke-id',
			SALESFORCE_CLIENT_SECRET: 'smoke-secret',
		};
		const check = spawnSync('bun', [CLI_PATH, 'project', 'settings', '--check'], { cwd: tmpDir, encoding: 'utf8', env: cleanEnv });
		const checkOut = check.stdout + check.stderr;
		// The report line, not the whole output: the table above it lists every setting, whatever its status.
		const report = checkOut.split('\n').find((l) => l.includes('unset or invalid:')) ?? '';
		if (check.status !== 1 || !/SALESFORCE_CLIENT_ID/.test(report) || !/SALESFORCE_CLIENT_SECRET/.test(report) || !/DATABASE_URL/.test(report)) {
			throw new Error(`project settings --check should fail naming the database and both Salesforce secrets in its report; exit ${check.status}:\n${checkOut}`);
		}
		const checkSet = spawnSync('bun', [CLI_PATH, 'project', 'settings', '--check'], { cwd: tmpDir, encoding: 'utf8', env: SET });
		if (checkSet.status !== 0) throw new Error(`project settings --check should pass once set:\n${checkSet.stdout}${checkSet.stderr}`);
		if (/smoke-id|smoke-secret/.test(checkSet.stdout + checkSet.stderr)) throw new Error('project settings printed a secret');
		const envExample = fs.readFileSync(path.join(tmpDir, '.env.example'), 'utf8');
		for (const line of ['SALESFORCE_CLIENT_ID=', 'SALESFORCE_CLIENT_SECRET=', '# SALESFORCE_BASE_URL=https://login.salesforce.com', '\nDATABASE_URL=\n']) {
			if (!envExample.includes(line)) throw new Error(`.env.example should carry ${line}:\n${envExample}`);
		}
		const settingsTs = fs.readFileSync(path.join(tmpDir, 'src/generated/settings.ts'), 'utf8');
		if (!settingsTs.includes("clientId: { env: 'SALESFORCE_CLIENT_ID', secret: true, format: 'string' },")) {
			throw new Error(`settings.ts should declare salesforce.clientId:\n${settingsTs}`);
		}
		const unset = spawnSync('bun', ['src/main.ts'], { cwd: tmpDir, encoding: 'utf8', env: cleanEnv });
		const unsetOut = unset.stdout + unset.stderr;
		if (unset.status === 0 || !/3 settings could not be loaded/.test(unsetOut) || !/SALESFORCE_CLIENT_SECRET/.test(unsetOut) || !/DATABASE_URL/.test(unsetOut)) {
			throw new Error(`main.ts should fail at compose naming the three missing settings; exit ${unset.status}:\n${unsetOut}`);
		}
		log('settings: the check names what is missing and passes once set; compose fails once naming all three; .env.example and settings.ts carry them');

		const main = spawnSync('bun', ['src/main.ts'], { cwd: tmpDir, encoding: 'utf8', env: SET });
		const order = /composed: (.*)/.exec(main.stdout)?.[1] ?? '';
		const expected = ['settings', 'salesforceProvider', 'googleProvider', 'crmAdapters', 'calendarAdapters', 'mailAdapters', 'transcriptAdapters', 'integrations'];
		if (main.status !== 0 || !expected.every((n) => order.split(', ').includes(n))) {
			throw new Error(`main.ts should compose ${expected.join(', ')}; exit ${main.status}:\n${main.stdout}${main.stderr}`);
		}
		if (order.split(', ').indexOf('integrations') < order.split(', ').indexOf('entities')) {
			throw new Error(`the integrations module is composed before the entity module it reads: ${order}`);
		}
		log(`main.ts: composed ${order}`);
	} catch (err: unknown) {
		logError(err instanceof Error ? err.message : String(err));
		exitCode = 1;
	} finally {
		cleanup(tmpDir);
	}
	log(exitCode === 0 ? 'smoke-integration (pattern-stack) PASS' : 'smoke-integration (pattern-stack) FAIL');
	return exitCode;
}

(process.argv.includes('--wiring') && process.argv[process.argv.indexOf('--wiring') + 1] === 'pattern-stack'
	? patternStackLeg()
	: main()
).then((code) => process.exit(code));
