#!/usr/bin/env bun
/**
 * Subsystems smoke — locks in the #6 swe-brain-unblock criterion + the
 * events/jobs/bridge dependency-graph wiring.
 *
 * Sibling to `run-smoke.ts` (which installs the COMBINER subsystems —
 * observability + auth + auth-integrations — and therefore never exercises
 * the alternate-backend prune path). This one installs the three real
 * implementation subsystems that share a dependency graph (events → jobs →
 * bridge — bridge consumes both) with their default `drizzle` backend,
 * generates a fixture entity, and validates the full consumer tree against
 * both type-level (`tsc`) and runtime-level (Nest boot) contracts.
 *
 * Acceptance:
 *   1. `tsc --noEmit` reports zero errors against the consumer tree.
 *   2. No `src/shared/subsystems` exclude appears in the generated
 *      `tsconfig.json` (consumers who workaround-excluded those after
 *      0.9.x must be able to drop the exclude).
 *   3. No static `from 'bullmq'` / `from 'ioredis'` line survives in the
 *      vendored subsystem tree (the lazy-load + filter contract from #6).
 *   4. Programmatic `NestFactory.create(AppModule)` + `app.init()` resolves
 *      cleanly, with `JobsEngineModule`'s executor and registry bound (the
 *      smoke's own `defineJob` registered) and the bridge's `EVENT_FLOW`
 *      resolved. Any failure is a regression in the bridge ↔ jobs ↔ events
 *      dependency graph (JOBS-3). See `verify-subsystems-boot.ts`.
 *
 * A regression here means a future PR re-introduced the static-import
 * leak that forced swe-brain to exclude `src/shared/subsystems` in 0.9.x,
 * OR broke the events/jobs/bridge wiring at the module-graph level.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grantEverything } from '../_grant-everything';
import { composeSubsystemModules } from './_compose-subsystems';
import { bindSmokeSignIn } from './_sign-in';
import { tscGateErrors } from './_consumer-errors';
import { addJobsPackage, installPackageRuntime } from './_package-runtime';
import { cli, installTarballs, TARBALL } from './_tarball';
import { DRIZZLE_KIT, DRIZZLE_ORM } from '../../src/config/drizzle-version';
import { runCommand } from './_run-command';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI_PATH = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');
const FIXTURES_DIR = path.join(REPO_ROOT, 'test', 'smoke', 'fixtures');

const KEEP = process.env.KEEP_SMOKE_DIR === '1';

// Same pinned set as the main smoke — must stay in sync if the main smoke's
// list moves. drizzle-orm is pinned exactly to the repo's devDep prerelease.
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
const DEV_DEPS = ['typescript@5', DRIZZLE_KIT, '@types/bun', '@types/pg@8'];

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

const t0 = Date.now();
const elapsed = (): string => `[+${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`;
const log = (msg: string): void => console.log(`${elapsed()} ${msg}`);
const logError = (msg: string): void => console.error(`${elapsed()} [FAIL] ${msg}`);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function run(cmd: string, cwd: string): void {
	log(`$ ${cmd}`);
	runCommand(cmd, { cwd, stdio: 'inherit', env: process.env });
}

function runSilent(cmd: string, cwd: string, env: NodeJS.ProcessEnv = {}): { code: number | null; out: string; err: string } {
	const parts = cmd.split(' ');
	const r = spawnSync(parts[0], parts.slice(1), { cwd, encoding: 'utf-8', env: { ...process.env, ...env } });
	// `null` (killed / never started) is kept, never mapped to success (#688).
	return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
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
 * Walk every `.ts` file under a directory; return any line that contains a
 * top-level static `from '<pkg>'` import for one of the listed packages.
 * Dynamic `await import('<pkg>')` expressions are NOT matched — they're the
 * lazy-load mechanism #6 explicitly relies on (the consumer's tsc treats
 * non-literal specifiers as `any`).
 */
function findStaticPeerImports(dir: string, pkgs: string[]): string[] {
	const offenders: string[] = [];
	const re = new RegExp(`^\\s*import[^;]*\\sfrom\\s+['"](${pkgs.join('|')})['"]`, 'm');
	const walk = (d: string): void => {
		if (!fs.existsSync(d)) return;
		for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!entry.name.endsWith('.ts')) continue;
			const src = fs.readFileSync(full, 'utf-8');
			if (re.test(src)) offenders.push(full);
		}
	};
	walk(dir);
	return offenders;
}

// ---------------------------------------------------------------------------
// Vendored leg — installs the real implementation subsystems against `@shared/*`
// ---------------------------------------------------------------------------

async function vendoredLeg(): Promise<number> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-smoke-subsystems-'));
	log(`[vendored] tmp dir: ${tmpDir}`);

	let exitCode = 0;

	try {
		// 1. bun init + install pinned deps.
		run('bun init -y', tmpDir);
		run(`bun add ${RUNTIME_DEPS.join(' ')}`, tmpDir);
		run(`bun add -D ${DEV_DEPS.join(' ')}`, tmpDir);
		addJobsPackage(tmpDir, run);

		// 2. codegen project init. `--runtime vendored` (ADR-037) — this smoke
		//    vendors + compiles the runtime subsystems against `@shared/*`, so it
		//    is the vendored flow; the new `package` default would skip vendoring.
		run(`bun ${CLI_PATH} project init --yes --with-tsconfig --runtime vendored`, tmpDir);

		// 3. Copy the minimal fixture set (account + contact) — same shape
		//    the main smoke uses for its non-relationship scenario.
		const entitiesDir = path.join(tmpDir, 'entities');
		fs.mkdirSync(entitiesDir, { recursive: true });
		for (const f of fs.readdirSync(FIXTURES_DIR).filter((x) => x.endsWith('.yaml'))) {
			fs.copyFileSync(path.join(FIXTURES_DIR, f), path.join(entitiesDir, f));
		}

		// 4. Generate the entity layer.
		grantEverything(tmpDir);
		run(`bun ${CLI_PATH} entity new --all --force`, tmpDir);

		// 5. Install events + jobs + bridge (drizzle defaults — the real
		//    consumer path). NO --backend flag: this exercises the default
		//    the swe-brain dogfood actually hits. Bridge is the
		//    dependency-graph linchpin — it consumes both events tokens
		//    (EVENT_BUS) and the jobs engine (JobStarter), and any
		//    re-export gap analogous to the ones D first missed in
		//    events/jobs would surface here.
		run(`bun ${CLI_PATH} subsystem install events`, tmpDir);
		run(`bun ${CLI_PATH} subsystem install jobs`, tmpDir);
		// JOBS-1 (#661): the install regenerates `subsystems.ts`, `app-config.ts` and the job registry from the
		// `jobs:` block it just injected (`worker_mode: embedded`) — no second command (JOBS-3 shapes).
		{
			const barrel = fs.readFileSync(path.join(tmpDir, 'src/generated/subsystems.ts'), 'utf-8');
			const appConfig = fs.readFileSync(path.join(tmpDir, 'src/generated/app-config.ts'), 'utf-8');
			const registryPath = path.join(tmpDir, 'src/generated/jobs.ts');
			const expected: Array<[string, boolean]> = [
				[
					'JobsEngineModule.forRoot({ definitions: jobDefinitions, worker: true, limiters: jobLimiters, inProcess: jobsInProcessOptions })',
					barrel.includes(
						'JobsEngineModule.forRoot({ definitions: jobDefinitions, worker: true, limiters: jobLimiters, inProcess: jobsInProcessOptions })',
					),
				],
				[
					'app-config.ts jobLimiters: interactive 20, batch 5',
					/export const jobLimiters = \{\s*"interactive": \{\s*"inFlight": 20\s*\},\s*"batch": \{\s*"inFlight": 5\s*\}/.test(appConfig),
				],
				['src/generated/jobs.ts (the job registry)', fs.existsSync(registryPath)],
			];
			const missing = expected.filter(([, ok]) => !ok).map(([what]) => what);
			if (missing.length > 0) {
				throw new Error(
					`subsystem install jobs did not regenerate from the jobs: block it injected (#661) — missing:\n  ${missing.join('\n  ')}\n--- subsystems.ts\n${barrel}\n--- app-config.ts\n${appConfig}`,
				);
			}
			log('jobs install regenerated subsystems.ts + app-config.ts + jobs.ts from the injected jobs: block (#661)');
		}
		// A job of the app's own (JOBS-3): a `defineJob` export under src/jobs/ joins the generated registry on the next
		// `entity new`, its step's limiter must be a declared pool, and the boot check asserts it is registered.
		fs.mkdirSync(path.join(tmpDir, 'src/jobs'), { recursive: true });
		fs.writeFileSync(
			path.join(tmpDir, 'src/jobs/ping.job.ts'),
			[
				"import { defineJob, step } from '@pattern-stack/jobs';",
				"import { z } from 'zod';",
				'',
				'export const pingJob = defineJob({',
				"  key: 'smoke.ping',",
				'  input: z.object({ at: z.string() }),',
				'  output: z.object({ pong: z.string() }),',
				'  limits: { maxItems: 1, maxUsd: 1, maxCalls: 1, maxDurationMs: 60_000 },',
				"  steps: (s) => s.add('pong', step({ limiter: 'batch', run: ({ input }) => ({ pong: input.at }) })),",
				'});',
				'',
			].join('\n'),
		);
		run(`bun ${CLI_PATH} subsystem install bridge`, tmpDir);
		// #473 — observability is a combiner (ADR-025) that composes the read
		// ports above via @Optional() DI. Installing it here exercises the
		// composer the issue added (it must emit ObservabilityModule.forRoot
		// AFTER the four infra subsystems in SUBSYSTEM_MODULES).
		run(`bun ${CLI_PATH} subsystem install observability`, tmpDir);

		// 5a-prep. The jobs install scaffold defaults `worker_mode: embedded`
		//   in codegen.config.yaml, which has the barrel compose
		//   `JobsEngineModule.forRoot({ worker: true })`: the executor polls
		//   Postgres from bootstrap, which we can't satisfy without a real DB.
		//   For the smoke boot check, flip to `worker_mode: standalone`
		//   (`worker: false`) so the boot exercises the Events + Jobs + Bridge
		//   graph without a query. The
		//   `subsystem install events --force` rerun below
		//   regenerates the barrel against the patched config.
		{
			const configPath = path.join(tmpDir, 'codegen.config.yaml');
			const cfg = fs.readFileSync(configPath, 'utf-8');
			// Replace the worker_mode line in the `jobs:` block. The block
			// emits a single `worker_mode: <value>` entry; a forgiving regex
			// rewrites both `embedded` and an explicitly-written `standalone`
			// (idempotent).
			const patched = cfg.replace(
				/^(\s*worker_mode:\s*)\w+/m,
				'$1standalone',
			);
			if (patched === cfg) {
				log('warning: jobs.worker_mode key not found in codegen.config.yaml; boot check may hit DB I/O');
			} else {
				fs.writeFileSync(configPath, patched, 'utf-8');
			}
		}

		// 5a. Second pass of `entity new --all` AFTER bridge install — the
		//     bridge-registry generator only emits
		//     `<subsystemsRoot>/bridge/generated/registry.ts` when the bridge
		//     dir exists, and bridge.module.ts statically imports from it. The
		//     events-side `generated/bus.ts` is regenerated the same way.
		//     One additional run is cheap. (It exists for the bridge install,
		//     not for has_many wiring, which one run settles, #815.)
		grantEverything(tmpDir);
		run(`bun ${CLI_PATH} entity new --all --force`, tmpDir);

		// 5a-post. Re-install events with --force (NO --force-config — we
		//   want to KEEP the patched `worker_mode: standalone`). The
		//   subsystem install flow regenerates `src/generated/subsystems.ts`
		//   from the current codegen.config.yaml, so after this the barrel
		//   composes `JobsEngineModule.forRoot({ …, worker: false, … })`. Cheap re-run.
		run(`bun ${CLI_PATH} subsystem install events --force`, tmpDir);

		// 5b. Sanity check: the install scaffold should have appended the
		//     `bridge:` config block, and bridge.module.ts must be present
		//     in the vendored tree. Both conditions are what makes the
		//     barrel composer emit `BridgeModule.forRoot(...)`.
		const configYamlAfter = fs.readFileSync(
			path.join(tmpDir, 'codegen.config.yaml'),
			'utf-8',
		);
		if (!configYamlAfter.includes('bridge:')) {
			throw new Error('bridge: block missing from codegen.config.yaml after install');
		}
		const bridgeModulePath = path.join(
			tmpDir,
			'src/shared/subsystems/bridge/bridge.module.ts',
		);
		if (!fs.existsSync(bridgeModulePath)) {
			throw new Error(`bridge.module.ts missing after install: ${bridgeModulePath}`);
		}
		const barrelPath = path.join(tmpDir, 'src/generated/subsystems.ts');
		const barrel = fs.readFileSync(barrelPath, 'utf-8');

		// 0.20.x (#472/#473) — EVERY installed subsystem with a composer must emit
		// its `forRoot` into SUBSYSTEM_MODULES. This class of gap (install adds a
		// config entry but the barrel never wires the module) has now bitten twice
		// — events' scheduler (#471/#472) and observability (#473) — and survived
		// because nothing end-to-end asserted forRoot presence per subsystem.
		// Assert the module-name → forRoot mapping for everything this smoke
		// installs (the four infra subsystems + the observability combiner).
		const expectedForRoots: Record<string, string> = {
			events: 'EventsModule.forRoot',
			jobs: 'JobsEngineModule.forRoot',
			bridge: 'BridgeModule.forRoot',
			observability: 'ObservabilityModule.forRoot',
		};
		for (const [name, frag] of Object.entries(expectedForRoots)) {
			if (!barrel.includes(frag)) {
				throw new Error(
					`generated barrel does not include ${frag}(...) after ` +
						`installing '${name}' (install added the config entry but the ` +
						`barrel never wired the module):\n${barrel}`,
				);
			}
		}

		// #473 — observability is a combiner: its forRoot MUST register AFTER the
		// read ports it composes (it consumes their tokens via @Optional() DI).
		// Assert it comes after jobs/bridge in the emitted SUBSYSTEM_MODULES.
		const obsIdx = barrel.indexOf('ObservabilityModule.forRoot');
		for (const before of ['JobsEngineModule.forRoot', 'BridgeModule.forRoot']) {
			if (obsIdx < barrel.indexOf(before)) {
				throw new Error(
					`ObservabilityModule.forRoot must register AFTER ${before} ` +
						`(combiner composes its read port via @Optional() DI):\n${barrel}`,
				);
			}
		}

		// ADR-039 / 0.20.1 — the barrel MUST thread the consumer's generated
		// `eventRegistry` into `EventsModule.forRoot`, or `EventSchedulerLifecycle`
		// never spawns and scheduled events silently don't tick (the 0.20.0 gap
		// that survived because nothing end-to-end checked the threading). Assert
		// both the import and the forRoot option, on the real generated barrel.
		if (!/import \{ eventRegistry \} from '[^']+'/.test(barrel)) {
			throw new Error(
				`generated barrel does not import eventRegistry (ADR-039 scheduler threading):\n${barrel}`,
			);
		}
		if (!/EventsModule\.forRoot\(\{[^}]*eventRegistry[^}]*\}\)/.test(barrel)) {
			throw new Error(
				`generated barrel's EventsModule.forRoot does not thread eventRegistry ` +
					`(ADR-039 scheduler would never spawn):\n${barrel}`,
			);
		}

		// 5c. Wire SUBSYSTEM_MODULES into AppModule — the manual step the CLI's install leaves (see the helper), so the
		//     boot check exercises the bridge ↔ jobs ↔ events dependency graph for real.
		composeSubsystemModules(tmpDir);
		// And a sign-in: the boot check starts an app with an entity's routes, which refuses without one.
		bindSmokeSignIn(path.join(tmpDir, 'src', 'app.module.ts'), 'vendored');

		// 6. Acceptance #2 — assert no subsystem excludes leaked into the
		//    generated tsconfig.json. Consumers who hand-excluded
		//    `src/shared/subsystems` as a 0.9.x workaround must be able to drop
		//    that exclude; if `project init` or `subsystem install` started
		//    emitting an exclude, this catches it.
		const tsconfigPath = path.join(tmpDir, 'tsconfig.json');
		const tsconfigRaw = fs.readFileSync(tsconfigPath, 'utf-8');
		if (tsconfigRaw.includes('subsystems')) {
			throw new Error(
				`tsconfig.json mentions 'subsystems' — likely a leaked exclude:\n${tsconfigRaw}`,
			);
		}

		// 7. Acceptance #3 — assert no static `from 'bullmq'` / `from 'ioredis'`
		//    line survives in the vendored subsystem tree. The non-literal
		//    `await import(spec)` pattern in events.module is fine (it doesn't match the regex). Locks in the contract from
		//    #6 — a future PR that re-introduces a static import is caught
		//    here, not after smoke users hit TS2307.
		const subsystemsRoot = path.join(tmpDir, 'src/shared/subsystems');
		const staticOffenders = findStaticPeerImports(subsystemsRoot, ['bullmq', 'ioredis']);
		if (staticOffenders.length > 0) {
			throw new Error(
				`found static 'bullmq'/'ioredis' imports in vendored subsystem tree (would force the consumer's tsc to resolve unbundled peer deps):\n  ${staticOffenders.join('\n  ')}`,
			);
		}

		// 8. Acceptance #1 — bunx tsc --noEmit over the WHOLE consumer tree.
		//    This is the swe-brain-unblock criterion: drizzle install + entity
		//    generation + full-tree typecheck, zero errors, no excludes.
		log('running bunx tsc --noEmit --skipLibCheck (full consumer tree, no subsystem excludes)');
		const tsc = runSilent('bunx tsc --noEmit --skipLibCheck', tmpDir);
		const errs = tscGateErrors({ code: tsc.code, output: tsc.out + tsc.err }, tmpDir);
		if (errs.length > 0) {
			for (const line of errs) console.error(line);
			logError(`${errs.length} typecheck error(s) in consumer-emitted code`);
			exitCode = 1;
		} else {
			log('tsc OK — consumer tree typechecks with no subsystem excludes');
		}

		// 9. Acceptance #4 — programmatic Nest boot. Mirror the openapi
		//    verifier's `NestFactory.create + app.init` pattern (see
		//    test/smoke/verify-openapi.ts): a clean boot with the jobs engine,
		//    the smoke's own job and the bridge facade resolved (JOBS-3).
		if (exitCode === 0) {
			log('verifying programmatic AppModule boot (events ↔ jobs ↔ bridge wiring)');
			const verifyResult = runSilent(
				`bun ${path.join(REPO_ROOT, 'test', 'smoke', 'verify-subsystems-boot.ts')} ${tmpDir} smoke.ping`,
				tmpDir,
			);
			if (verifyResult.code !== 0) {
				if (verifyResult.out.trim()) console.error(verifyResult.out);
				if (verifyResult.err.trim()) console.error(verifyResult.err);
				logError('subsystems boot verification failed');
				exitCode = 1;
			} else {
				if (verifyResult.out.trim()) {
					for (const line of verifyResult.out.split('\n')) {
						if (line.trim()) log(`  ${line}`);
					}
				}
				log('boot OK — events/jobs/bridge dependency graph wired correctly');
			}
		}
	} catch (err: unknown) {
		logError(err instanceof Error ? err.message : String(err));
		exitCode = 1;
	} finally {
		cleanup(tmpDir);
	}

	log(exitCode === 0 ? '[vendored] subsystems smoke PASS' : '[vendored] subsystems smoke FAIL');
	return exitCode;
}

// ---------------------------------------------------------------------------
// Package leg (#517) — package mode is the ADR-037 DEFAULT. The runtime is in
// the package (`installPackageRuntime`: the checkout's, behind the real
// `exports` map), so an install writes only what is the app's own: the jobs
// worker + `main.ts` hook, and the auth-integrations starter.
//
// Acceptance:
//   1. `src/worker.ts` exists after a package-mode jobs install.
//   2. The worker starts `JOBS_EXECUTOR` from `@pattern-stack/jobs/nest` and
//      carries NO `@shared/subsystems` reference (the vendored specifier) and
//      none of ADR-022's JobWorkerModule (JOBS-3).
//   3. No subsystem is vendored: `src/shared/subsystems` doesn't exist, so an
//      import of it can't resolve.
//   4. The whole project typechecks, the starter and the worker included.
//   5. The app answers an OAuth connect, and the starter saves the account: the
//      package's guard, controller and key and the starter read the same tokens
//      (`fixtures/connect-probe/connect-probe.ts`).
//
// `just test-post-publish` runs this leg from the packed tarball too.
// ---------------------------------------------------------------------------

/**
 * What the CLI leaves to a person: the starter's module in AppModule, by the import line the install's TODO prints (a
 * path that leads nowhere fails the typecheck), and `AuthModule` with its connect routes on.
 */
function wireStarter(tmpDir: string): void {
	const appModulePath = path.join(tmpDir, 'src', 'app.module.ts');
	const src = fs.readFileSync(appModulePath, 'utf-8');
	const printed = /^\/\/ +(import \{ ConnectionsAuthModule \} from '[^']+';)$/m.exec(src)?.[1];
	const wired = src.replace(
		/AuthModule\.forRoot\(\{([^}]*?),? \}\),/,
		"AuthModule.forRoot({$1, enableController: true, redirectUriBase: 'http://localhost:3000' }), ConnectionsAuthModule,",
	);
	if (!printed || wired === src) {
		throw new Error(`app.module.ts has no ConnectionsAuthModule import to follow, or no AuthModule.forRoot to add it after:\n${src}`);
	}
	fs.writeFileSync(appModulePath, `${printed}\n${wired}`, 'utf-8');
}

async function packageLeg(): Promise<number> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-smoke-subsystems-pkg-'));
	log(`[package] tmp dir: ${tmpDir}`);

	let exitCode = 0;

	try {
		// 1. bun init + install pinned deps (same set as the vendored leg).
		run('bun init -y', tmpDir);
		run(`bun add ${RUNTIME_DEPS.join(' ')}`, tmpDir);
		run(`bun add -D ${DEV_DEPS.join(' ')}`, tmpDir);
		if (TARBALL) {
			installTarballs(tmpDir, run);
		} else {
			addJobsPackage(tmpDir, run);
			installPackageRuntime(tmpDir);
		}

		// 2. project init in PACKAGE mode (the ADR-037 default — pass it
		//    explicitly for clarity). Package mode vendors no runtime tree;
		//    subsystems resolve from the published package. main.ts lands here so
		//    the embedded-mode hook has an injection target.
		run(`${cli(tmpDir)} project init --yes --with-tsconfig --runtime package`, tmpDir);

		// 3. Install jobs in package mode — THE #517 path. Emits src/worker.ts +
		//    the src/main.ts embedded-mode hook; skips the schema template.
		run(`${cli(tmpDir)} subsystem install jobs`, tmpDir);

		// 4. Acceptance #1 — worker.ts emitted (consumer-owned, NOT vendored).
		const workerPath = path.join(tmpDir, 'src', 'worker.ts');
		if (!fs.existsSync(workerPath)) {
			throw new Error(
				`package-mode jobs install did not emit src/worker.ts — executePackageMode short-circuited the scaffold (the #517 regression):\n${workerPath}`,
			);
		}
		const worker = fs.readFileSync(workerPath, 'utf-8');

		// Acceptance #2 — the worker starts @pattern-stack/jobs' executor out of the app's own graph (JOBS-3).
		if (!worker.includes("import { JOBS_EXECUTOR } from '@pattern-stack/jobs/nest';") || !worker.includes('(JOBS_EXECUTOR).start()')) {
			throw new Error(`src/worker.ts does not start JOBS_EXECUTOR from @pattern-stack/jobs/nest:\n${worker}`);
		}
		if (worker.includes('JobWorkerModule')) {
			throw new Error(`src/worker.ts still names ADR-022's JobWorkerModule:\n${worker}`);
		}
		if (worker.includes('@shared/subsystems')) {
			throw new Error(
				`src/worker.ts references '@shared/subsystems' in package mode — the vendored ` +
					`specifier leaked into the package-mode worker:\n${worker}`,
			);
		}

		// NOTE on the main.ts hook: the package-leg deliberately does NOT assert
		// the embedded-mode hook landed in the init-emitted main.ts. That
		// injection is pre-existingly broken (independent of #517 — same in
		// vendored mode), and the root cause is a broken `skip_if`, NOT the
		// `after:` anchor (issue #520): `prompt.js` omits `mainHookInjected` from
		// its returned context, so `skip_if: "<%= mainHookInjected %>"` renders the
		// literal `true`, which hygen regex-matches against `main.ts`'s
		// `persistAuthorization: true` → false-positive skip. The hook's injection
		// against a clean main.ts is covered by the subsystem.test.ts unit case;
		// see docs/specs/JOB-6.md Open Questions + issue #520 for the diagnosis.

		// 5. auth and its starter, in the order the starter's README gives. The
		//    starter brings the `connection` entity, the only one here.
		run(`${cli(tmpDir)} subsystem install auth`, tmpDir);
		run(`${cli(tmpDir)} project upgrade-auth`, tmpDir);
		run(`${cli(tmpDir)} subsystem install auth-integrations`, tmpDir);
		run(`${cli(tmpDir)} entity new --all`, tmpDir);
		wireStarter(tmpDir);
		fs.copyFileSync(path.join(FIXTURES_DIR, 'connect-probe', 'connect-probe.ts'), path.join(tmpDir, 'src', 'connect-probe.ts'));

		// Acceptance #3 — nothing vendored.
		const vendoredRoot = path.join(tmpDir, 'src/shared/subsystems');
		if (fs.existsSync(vendoredRoot)) {
			throw new Error(`package mode vendored a subsystem: ${vendoredRoot} exists`);
		}

		// Acceptance #4 — the whole project typechecks.
		log('[package] running bunx tsc --noEmit --skipLibCheck (the whole project)');
		const tsc = runSilent('bunx tsc --noEmit --skipLibCheck', tmpDir);
		const errs = tscGateErrors({ code: tsc.code, output: tsc.out + tsc.err }, tmpDir);
		if (errs.length > 0) {
			for (const line of errs) console.error(line);
			throw new Error(`[package] ${errs.length} typecheck error(s) in the project`);
		}
		log('[package] tsc OK — the worker and the auth-integrations starter included');

		// Acceptance #5 — the app answers. pg.Pool connects on the first query, and the probe makes none.
		const connect = runSilent('bun src/connect-probe.ts', tmpDir, {
			DATABASE_URL: 'postgresql://stub:stub@127.0.0.1:1/stub',
			INTEGRATION_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
		});
		if (connect.code !== 0) {
			throw new Error(`[package] an OAuth connect through the starter failed:\n${connect.out}${connect.err}`);
		}
		log(`[package] boot OK — ${connect.out.trim()}`);
	} catch (err: unknown) {
		logError(err instanceof Error ? err.message : String(err));
		exitCode = 1;
	} finally {
		cleanup(tmpDir);
	}

	log(exitCode === 0 ? '[package] subsystems smoke PASS' : '[package] subsystems smoke FAIL');
	return exitCode;
}

// ---------------------------------------------------------------------------
// Main — run both legs; fail if either fails.
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
	// The tarball smoke runs the package leg alone: its vendored project is `run-smoke.ts`.
	const vendored = TARBALL ? 0 : await vendoredLeg();
	const pkg = await packageLeg();
	const exitCode = vendored === 0 && pkg === 0 ? 0 : 1;
	log(exitCode === 0 ? `subsystems smoke PASS (${TARBALL ? 'package, from the tarball' : 'vendored + package'})` : 'subsystems smoke FAIL');
	return exitCode;
}

main().then((code) => process.exit(code));
