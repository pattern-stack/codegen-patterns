/**
 * Pure resolver for the Hygen locals consumed by `templates/subsystem/jobs/`.
 *
 * JOB-6: `subsystem install jobs` runs after `copyRuntime` and invokes the
 * jobs scaffold generator. The locals that steer the three templates
 * (worker.ejs.t, main-hook.ejs.t, codegen-config-jobs-block.ejs.t)
 * are computed by this function so the CLI
 * command stays thin and the logic stays unit-testable.
 *
 * This module is filesystem-unaware except via injected probes — callers
 * pass `fileExists(p)` rather than us reaching for `node:fs` directly. That
 * keeps the unit test suite pure (see cli-jobs-scaffold-locals.test.ts).
 */
import path from 'node:path';

import type { CodegenConfig } from './context.js';
import { projectLayout } from './project-layout.js';

export interface JobsScaffoldLocals {
	/** Fallback basename for logs; not rendered in templates today. */
	appName: string;
	/** Where `main-hook.ejs.t` injects the embedded-mode guidance block. */
	mainTsPath: string;
	/** Where `codegen-config-jobs-block.ejs.t` appends the `jobs:` block. */
	configPath: string;
	/** Existence check for the standalone worker entrypoint; used by `skip_if`. */
	workerExists: boolean;
	/** Where `worker.ejs.t` writes the worker bootstrap. Sits at `src/worker.ts`
	 * (next to `app.module.ts`) so it lands inside the default tsconfig include
	 * and the relative `./app.module` import resolves (#513). */
	workerPath: string;
	/** Sentinel-based idempotence flag for `main-hook.ejs.t`'s `skip_if`. */
	mainHookInjected: boolean;
}

export interface JobsScaffoldLocalsInput {
	/** Absolute working directory of the consumer project. */
	cwd: string;
	/** Parsed codegen.config.yaml (may be null on a brand-new init). */
	config: CodegenConfig | null;
	/** Injected fs probe. Implementations: `(p) => fs.existsSync(p)`. */
	fileExists: (absolutePath: string) => boolean;
	/** Injected fs read probe; returns null when the file is absent. */
	readFile: (absolutePath: string) => string | null;
}

/** Literal first line of the comment block emitted by `main-hook.ejs.t`. Must
 * match the template content exactly (including the em-dash) so re-running the
 * install detects the prior injection and skips. */
const MAIN_HOOK_SENTINEL = 'JOBS — the job executor (@pattern-stack/jobs, JOBS-3)';

/** Hygen front-matter treats any non-empty string as truthy for `skip_if`, so the
 * boolean-ish locals must render as the literal 'true' / empty string. EJS
 * serialises `Boolean` → 'true'/'false', so `skip_if: "false"` would also
 * evaluate truthy. Returning the boolean as the raw EJS expression value is
 * therefore unsafe; we stringify to '' when the worker doesn't exist. */
function workerSkipValue(exists: boolean): string {
	return exists ? 'true' : '';
}

/**
 * Resolve all Hygen locals for `subsystem install jobs` from config + cwd.
 *
 * - No template reads `worker_mode`: the composition is the barrel's, from the
 *   schema's one default (JOBS-1, #659).
 */
export function resolveJobsScaffoldLocals(
	input: JobsScaffoldLocalsInput,
): JobsScaffoldLocals {
	const { cwd, config, fileExists, readFile } = input;

	const layout = projectLayout(cwd, config);

	// #513: the worker sits at `<backend_src>/worker.ts`, next to
	// `app.module.ts` — inside the backend tsconfig `include`, and where the
	// relative `./app.module` import the AppModule-composition (D1) needs
	// resolves. Sibling of `main.ts` (#566: both from `paths.backend_src`).
	const workerPath = layout.workerTs;
	const mainTsPath = layout.mainTs;
	const configPath = path.resolve(cwd, 'codegen.config.yaml');

	const mainContent = readFile(mainTsPath);
	const mainHookInjected =
		mainContent !== null && mainContent.includes(MAIN_HOOK_SENTINEL);

	return {
		appName: path.basename(cwd),
		mainTsPath,
		configPath,
		workerExists: fileExists(workerPath),
		workerPath,
		mainHookInjected,
	};
}

/**
 * Serialise locals to the `--flag value` argv pairs Hygen consumes. Booleans
 * become `'true'` / `'false'`; numeric / string values pass through. Paths
 * are forwarded as absolute so Hygen's `to:` front-matter resolves relative
 * to them, not to Hygen's `cwd`.
 */
export function localsToHygenArgs(locals: JobsScaffoldLocals): string[] {
	return [
		'--appName', locals.appName,
		'--mainTsPath', locals.mainTsPath,
		'--configPath', locals.configPath,
		'--workerExists', workerSkipValue(locals.workerExists),
		'--workerPath', locals.workerPath,
		'--mainHookInjected', workerSkipValue(locals.mainHookInjected),
	];
}

/** What a current `worker.ts` does (JOBS-3): it starts the jobs executor out of the app's own graph. */
const CURRENT_WORKER_LINE = /\.get(?:<.*>)?\(JOBS_EXECUTOR\)\.start\(\)/;

/**
 * JOBS-3 — a `worker.ts` emitted before JOBS-3 boots ADR-022's `JobWorkerModule`, which no longer exists. The file is
 * emit-once and consumer-owned: no codemod rewrites it (I7). Returns the one-time manual edit when `content` lacks the
 * current start, else null.
 */
export function staleWorkerNotice(content: string, workerPath: string): string | null {
	if (CURRENT_WORKER_LINE.test(content)) return null;
	return [
		`${workerPath} predates JOBS-3: it boots ADR-022's JobWorkerModule, which is gone. One-time edit (or delete the file and re-run \`codegen subsystem install jobs\`):`,
		`  import { JOBS_EXECUTOR } from '@pattern-stack/jobs/nest';`,
		`  const app = await NestFactory.createApplicationContext(AppModule);`,
		`  await app.get(JOBS_EXECUTOR).start();   // replaces the WorkerAppModule + JobWorkerModule.forRoot(jobWorkerOptions)`,
	].join('\n');
}
