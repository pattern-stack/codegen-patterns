/**
 * Subsystem noun — install / list / remove (stub).
 *
 * Implements SPEC-CLI-03. Installs runtime subsystems (events/jobs/cache/
 * storage) into a user's project by copying `runtime/subsystems/<name>/`
 * plus any referenced runtime dependencies (types, constants).
 *
 * The `runtime/` directory is shipped-read-only; this command only reads it.
 */

import { copyRecorded, removeRecorded, writeRecorded } from '../../utils/written-files.js';
import { CONSUMER_SETUP_URL } from '../../../runtime/errors.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command, Option } from 'clipanion';
import type { CommandClass } from 'clipanion';

import {
	blockOf,
	detectConfigBlock,
	settingsLost,
	commentsLost,
	stripConfigBlock,
	type LostSetting,
	type ConfigBlockState,
	type SubsystemName as DetectorSubsystemName,
} from '../shared/config-block-detect.js';
import { loadContext, type Context } from '../shared/context.js';
import { TEMPLATED_SCHEMAS, writtenByTemplate } from '../shared/templated-schemas.js';
import { checkGitSafety } from '../shared/git-safety.js';
import { trackWrites, type OutputGuard } from '../shared/output-guard.js';
import { invokeHygen } from '../shared/hygen.js';
import {
	localsToHygenArgs as eventsLocalsToHygenArgs,
	resolveEventsScaffoldLocals,
} from '../shared/events-scaffold-locals.js';
import {
	localsToHygenArgs,
	resolveJobsScaffoldLocals,
	staleWorkerNotice,
	type JobsScaffoldLocals,
} from '../shared/jobs-scaffold-locals.js';
import {
	localsToHygenArgs as integrationLocalsToHygenArgs,
	resolveIntegrationScaffoldLocals,
} from '../shared/integration-scaffold-locals.js';
import {
	localsToHygenArgs as bridgeLocalsToHygenArgs,
	resolveBridgeScaffoldLocals,
} from '../shared/bridge-scaffold-locals.js';
import {
	localsToHygenArgs as authLocalsToHygenArgs,
	resolveAuthScaffoldLocals,
} from '../shared/auth-scaffold-locals.js';
import {
	localsToHygenArgs as authIntegrationsLocalsToHygenArgs,
	resolveAuthIntegrationsScaffoldLocals,
} from '../shared/auth-integrations-scaffold-locals.js';
import { copyRuntime } from '../shared/runtime-copier.js';
import {
	composesSubsystem,
	regenerateSubsystemBarrel,
} from '../shared/subsystem-barrel-generator.js';
import { SCHEMA_MODULE } from '../../config/schema-modules.js';
import { drizzleConfigWarning, schemaExportsSubsystems } from '../shared/drizzle-config.js';
import { subsystemTableRefusal } from '../shared/entity-render.js';
import { refreshDatabaseFiles } from '../shared/project-database.js';
import { regenerateSubsystemSchemaBarrel } from '../shared/subsystem-schema-generator.js';
import { referencedBy, SUBSYSTEM_TABLES, vendoredLeafFile } from '../shared/subsystem-tables.js';
import {
	INSTALL_FILE_FILTER,
	patternStackSubsystem,
	patternStackSubsystemRefusal,
} from '../shared/pattern-stack-subsystems.js';
import { hasTenants, turnTenantsOn } from '../shared/tenant-options.js';
import { principalSourceFile, installIdentity } from '../shared/identity-install.js';
import { keepFromEveryone, type InstallAccessResult } from '../shared/install-access.js';
import { rowFor } from '../../utils/keyed-row.js';
import { CONNECTIONS_AUTH_MODULE_FILE } from '../shared/subsystem-detect.js';
import { authInstalled } from '../shared/pattern-stack-composition.js';
import { generating } from '../../utils/generated-file.js';
import type { RuntimeMode } from '../shared/runtime-import.js';
import { configOrDefaults } from '../../config/project-config.js';
import { isPatternStackWiring, targetWiring, type TargetWiring } from '../../targets/apps.js';
import {
	SUBSYSTEMS,
	appBackend,
	isSubsystemInstalled,
	configuredSubsystemNames,
	detectInstalledSubsystems,
	detectSubsystemStates,
	type SubsystemDescriptor,
	type SubsystemName,
	type SubsystemBackend,
	type InstalledSubsystem,
} from '../shared/subsystem-detect.js';
import { resolveRuntimeMode, subsystemCoreImport, subsystemsImport } from '../shared/runtime-import.js';
import { ensureSubsystemInstalled } from '../shared/subsystems-install-config.js';
import { importSpecifier, projectLayout } from '../shared/project-layout.js';
import { writeAppConfig } from '../shared/app-config-generator.js';
import { loadCodegenConfig } from '../../config/project-config.js';

import { theme } from '../ui/theme.js';
import { icons } from '../ui/icons.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';
import { reportFailure, reportRegenerationFailure } from '../shared/generated-file.js';
import type { PaneOutput } from '../ui/pane.js';
import type { Hint } from '../ui/hints.js';
import type { NounModule } from '../noun-module.js';

// ---------------------------------------------------------------------------
// paths
// ---------------------------------------------------------------------------

function runtimeRoot(): string {
	// Dev (source): src/cli/commands/subsystem.ts → ../../../runtime
	// Published (bundled): dist/src/cli/index.js → ../../../runtime doesn't exist,
	// but dist/runtime does. Prefer the top-level runtime/ when present (dev),
	// fall back to dist/runtime/ (published npm tarball layout).
	const pkgRoot = path.resolve(import.meta.dirname, '..', '..', '..');
	const topLevel = path.join(pkgRoot, 'runtime');
	if (fs.existsSync(topLevel)) return topLevel;
	return path.join(pkgRoot, 'dist', 'runtime');
}

export function subsystemSource(name: SubsystemName): string {
	return path.join(runtimeRoot(), 'subsystems', name);
}

function describeSubsystem(name: string): SubsystemDescriptor | null {
	return SUBSYSTEMS.find((s) => s.name === name) ?? null;
}

/**
 * ADR-037 package-mode config-block map. For each subsystem that injects a
 * per-subsystem `<name>:` block into codegen.config.yaml, the detector name +
 * the Hygen action folder that injects it. cache / storage are absent — they
 * ship no config block, so package-mode install only records them in
 * `subsystems.install`. openapi-config / auth-integrations have their own
 * dedicated install flows and never reach the package-mode branch.
 */
const PACKAGE_CONFIG_BLOCK: Partial<
	Record<
		SubsystemName,
		{ detector: DetectorSubsystemName; actionFolder: ConfigBlockActionInput['actionFolder']; replacesWithoutForce?: true }
	>
> = {
	events: { detector: 'events', actionFolder: 'events-config' },
	jobs: { detector: 'jobs', actionFolder: 'jobs-config' },
	integration: { detector: 'integration', actionFolder: 'integration-config' },
	bridge: { detector: 'bridge', actionFolder: 'bridge-config' },
	observability: { detector: 'observability', actionFolder: 'observability-config' },
	auth: { detector: 'auth', actionFolder: 'auth-config' },
	// Its own install flow; here for the block `--force-config` replaces.
	'openapi-config': { detector: 'openapi', actionFolder: 'openapi-config', replacesWithoutForce: true },
};

// ---------------------------------------------------------------------------
// summary + hints
// ---------------------------------------------------------------------------

async function summary(ctx: Context): Promise<PaneOutput> {
	const installed = await detectInstalledSubsystems(ctx);
	const installedNames = new Set(installed.map((i) => i.name));
	const missing = SUBSYSTEMS.filter((s) => !installedNames.has(s.name));

	const body: string[] = [];

	if (installed.length === 0) {
		body.push(theme.muted('Available:'));
		for (const s of SUBSYSTEMS) {
			body.push(
				`  ${theme.muted(icons.dash)} ${s.name.padEnd(10)} ${theme.muted(s.description)}`
			);
		}
		body.push('');
		body.push(theme.muted('No subsystems installed yet.'));
		return {
			title: 'subsystems',
			body,
			footer: `0 of ${SUBSYSTEMS.length} subsystems installed`,
		};
	}

	body.push(theme.muted('Installed:'));
	for (const i of installed) {
		const rel = path.relative(ctx.cwd, i.path) || i.path;
		body.push(
			`  ${theme.success(icons.check)} ${i.name.padEnd(10)} ${theme.muted(
				`${i.backend} backend`
			)}   ${theme.muted(rel)}`
		);
	}

	if (missing.length > 0) {
		body.push('');
		body.push(theme.muted('Available:'));
		for (const s of missing) {
			body.push(
				`  ${theme.muted(icons.dash)} ${s.name.padEnd(10)} ${theme.muted('not installed')}`
			);
		}
	}

	return {
		title: 'subsystems',
		body,
		footer: `${installed.length} of ${SUBSYSTEMS.length} subsystems installed`,
	};
}

async function hints(ctx: Context): Promise<Hint[]> {
	if (!ctx.isInitialized) {
		return [{ command: 'codegen init', description: 'Initialize project' }];
	}
	const installed = await detectInstalledSubsystems(ctx);
	const installedNames = new Set(installed.map((i) => i.name));
	const missing = SUBSYSTEMS.filter((s) => !installedNames.has(s.name));

	if (missing.length === 0) {
		return [{ command: 'codegen subsystem list', description: 'List installed subsystems' }];
	}

	const out: Hint[] = [];
	for (const s of missing.slice(0, 3)) {
		out.push({
			command: `codegen subsystem install ${s.name}`,
			description: `Install the ${s.name} subsystem`,
		});
	}
	return out;
}

// ---------------------------------------------------------------------------
// SubsystemInstallCommand
// ---------------------------------------------------------------------------

function isValidBackend(
	name: SubsystemName,
	backend: string
): backend is SubsystemBackend {
	const desc = describeSubsystem(name);
	if (!desc) return false;
	return (desc.backends as string[]).includes(backend);
}

/** `*.schema.ts` files that hold no Drizzle table, so a memory install keeps them. */
const NON_TABLE_SCHEMAS = new Set(['detection-config.schema.ts']);

export function backendFileFilter(
	backend: SubsystemBackend,
	subsystemName: SubsystemName,
): (file: string) => boolean {
	return (file: string) => {
		// EVT-8, SYNC-7, #287: a schema a template writes from the app's config is not copied from the runtime source.
		if (file === TEMPLATED_SCHEMAS[subsystemName]) return false;

		// #6: alternate-backend pruning. Each subsystem ships every backend
		// variant in `runtime/subsystems/<name>/`, but vendoring the BACKEND
		// IMPLEMENTATION files into a consumer that picked another backend
		// drags peer deps (`ioredis`, `bullmq`) the consumer never installs.
		// Skip backend implementation files for backends that aren't the
		// selected one, regardless of which subsystem we're in:
		//
		//   - `*.redis-backend.ts`  — only vendor when backend === 'redis'
		//   - `*.bullmq-backend.ts` — only vendor when backend === 'bullmq'
		//
		// Memory backend gets the same pruning PLUS its existing skip of
		// `.drizzle-backend.ts` + `.schema.ts`. Drizzle / local / unknown
		// vendor everything EXCEPT the alternate-backend implementation
		// files.
		if (file.endsWith('.redis-backend.ts') && backend !== 'redis') return false;
		if (file.endsWith('.bullmq-backend.ts') && backend !== 'bullmq') return false;

		if (backend === 'memory') {
			if (file.endsWith('.drizzle-backend.ts')) return false;
			// Drizzle table schemas only: integration's `detection-config.schema.ts` is a Zod schema its core exports.
			if (file.endsWith('.schema.ts') && !NON_TABLE_SCHEMAS.has(file)) return false;
			return true;
		}
		// drizzle, local, or unknown — copy everything (memory backend is always
		// needed for tests, even when drizzle is the default runtime backend)
		return true;
	};
}

/**
 * Identity installs per `target.wiring` (ID-1): a refusal, or null to install. One row per wiring; the identity
 * plan's Nest step fills the Nest row.
 */
export const IDENTITY_INSTALL: Readonly<Record<TargetWiring, string | null>> = {
	nest:
		"the identity subsystem needs target.wiring: pattern-stack: under Nest it comes in a later step (the identity plan's " +
		'Nest step). Its workspace operations and the requester system are composed with @pattern-stack/wiring.',
	'pattern-stack': null,
};

export class SubsystemInstallCommand extends Command {
	static paths = [['subsystem', 'install']];
	static usage = Command.Usage({
		description: 'Install a runtime subsystem into the project',
		examples: [
			['Install the events subsystem', 'codegen subsystem install events'],
			['Install cache with the memory backend', 'codegen subsystem install cache --backend memory'],
			['Preview without writing', 'codegen subsystem install cache --dry-run'],
			['Reinstall, keeping the config block', 'codegen subsystem install jobs --force'],
		],
	});

	name = Option.String({ required: true });
	backend = Option.String('--backend', { required: false });
	target = Option.String('--target', { required: false });
	force = Option.Boolean('--force', false, {
		description: "Reinstall, writing over the subsystem's runtime files and its schema file (from your config)",
	});
	// #121 (F13): --force no longer clobbers the subsystem config block in
	// codegen.config.yaml. --force-config is the opt-in regeneration path.
	forceConfig = Option.Boolean('--force-config', false, {
		description: 'Replace the config block with the default one; stops over settings that would go, unless --yes',
	});
	yes = Option.Boolean('--yes,-y', false, { description: 'Let --force-config replace your settings' });
	dryRun = Option.Boolean('--dry-run', false);
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	/**
	 * Load `codegen.config.yaml`. Called once up front and again after the
	 * install writes the file (`subsystems.install`, the subsystem's config
	 * block): the barrel + app-config regeneration reads the config as written,
	 * never the context loaded before it — on both runtime paths (JOBS-1, #661).
	 */
	private loadInstallContext(): Promise<Context> {
		return loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});
	}

	private written: OutputGuard | null = null;

	/** What `--force-config --yes` replaces, for `--json`. */
	private replaced: LostSetting[] = [];
	private commentsReplaced = false;

	private replacedJson(): { replaced?: LostSetting[]; commentsReplaced?: true } {
		return {
			...(this.replaced.length > 0 ? { replaced: this.replaced } : {}),
			...(this.commentsReplaced ? { commentsReplaced: true as const } : {}),
		};
	}

	/**
	 * `--force-config` over a block with settings the default one doesn't have: names each, and stops unless `--yes`.
	 * Returns the exit code when the install is to stop, the new block when one replaces the app's, else null.
	 */
	private settingsForceConfigLoses(
		ctx: Context,
		block: NonNullable<(typeof PACKAGE_CONFIG_BLOCK)[SubsystemName]>,
		backend: SubsystemBackend,
	): number | Record<string, unknown> | null {
		const configPath = path.join(ctx.cwd, 'codegen.config.yaml');
		if (!fs.existsSync(configPath)) return null;
		const current = fs.readFileSync(configPath, 'utf-8');
		// A missing block loses nothing; a file that doesn't parse is the install's to refuse.
		if (detectConfigBlock(current, block.detector) !== 'present') return null;

		// The default block, as its own template writes it for this run.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-default-block-'));
		let lost: LostSetting[];
		let next: Record<string, unknown>;
		let comments: boolean;
		try {
			const fresh = path.join(dir, 'codegen.config.yaml');
			writeRecorded(fresh, '# default\n');
			const rendered = invokeConfigBlockHygen({
				cwd: ctx.cwd,
				actionFolder: block.actionFolder,
				configPath: fresh,
				subsystem: block.detector,
				outcome: 'inject',
				json: true,
				backend,
			});
			if (!rendered.ok) {
				return reportFailure('subsystem install', `the default \`${block.detector}:\` block could not be read: ${rendered.error}`);
			}
			const source = fs.readFileSync(fresh, 'utf-8');
			lost = settingsLost(current, source, block.detector);
			comments = commentsLost(current, source, block.detector);
			next = blockOf(source, block.detector);
		} finally {
			removeRecorded(dir, { recursive: true, force: true });
		}
		if (lost.length === 0 && !comments) return next;

		const settings = lost
			.map((s) => `  ${s.key}: ${JSON.stringify(s.old)} -> ${'new' in s ? JSON.stringify(s.new) : '(removed)'}`)
			.join('\n');
		const named =
			`--force-config replaces the whole \`${block.detector}:\` block of codegen.config.yaml with the default one. ` +
			(lost.length > 0
				? `These settings go${comments ? ', and the comments in it' : ''}:\n${settings}`
				: 'Your settings are the default ones, but the comments in it go.');
		if (this.yes) {
			this.replaced = lost;
			this.commentsReplaced = comments;
			printWarning(named);
			return next;
		}
		const error = `${named}\nNothing was written. Leave --force-config out to keep them, or add --yes to replace the block all the same.`;
		if (isJsonMode()) printJson({ command: 'subsystem install', status: 'error', error });
		else printError(error);
		return 1;
	}

	async execute(): Promise<number> {
		try {
			return await this.run();
		} finally {
			// GIT-1: what this writes is codegen's to the next `entity new`, however the run ended.
			if (!this.dryRun) this.written?.remember();
		}
	}

	private async run(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await this.loadInstallContext();
		this.written = trackWrites(ctx);

		const desc = describeSubsystem(this.name);
		if (!desc) {
			printError(
				`Unknown subsystem '${this.name}'. Known: ${SUBSYSTEMS.map((s) => s.name).join(', ')}`
			);
			return 2;
		}

		// Without `--backend`, a reinstall keeps the one the app has.
		const has = appBackend(ctx, desc.name);
		const backend = (this.backend ?? (has && desc.backends.includes(has) ? has : desc.defaultBackend)) as SubsystemBackend;
		if (this.backend && !isValidBackend(desc.name, this.backend)) {
			printError(
				`Backend '${this.backend}' not supported for '${desc.name}'. Valid: ${desc.backends.join(
					', '
				)}`
			);
			return 2;
		}

		// Under `target.wiring: pattern-stack` only events (S-1), integration (S-3) and auth (S-2) have a Nest-free system
		// yet; every other subsystem is refused by name, with the step that brings it. Events' Redis backend is Nest-only,
		// and auth's memory backend can't hold an OAuth state across processes.
		const patternStack = isPatternStackWiring(configOrDefaults(ctx.config).target);
		if (patternStack) {
			const refusal = patternStackSubsystemRefusal(desc.name, backend, ctx);
			if (refusal) {
				printError(refusal);
				return 2;
			}
		}

		// Before anything is written, on every install path.
		const block = PACKAGE_CONFIG_BLOCK[desc.name];
		// An installed subsystem is left alone without `--force`, its block too: nothing is said of replacing it.
		if (this.forceConfig && !this.force && block && !block.replacesWithoutForce && isSubsystemInstalled(ctx, desc.name)) {
			return reportFailure(
				'subsystem install',
				`${desc.name} is already installed, so --force-config would not replace its block. Nothing was changed. ` +
					'Add --force to reinstall it with the default block.',
			);
		}
		if (this.forceConfig && block) {
			const replaced = this.settingsForceConfigLoses(ctx, block, backend);
			if (typeof replaced === 'number') return replaced;
			// This run's templates read the new block, so the schema and the config agree when it ends.
			if (replaced) ctx.config = { ...ctx.config, [block.detector]: replaced } as Context['config'];
		}

		// OPENAPI-4: `openapi-config` is a config-only pseudo-subsystem.
		// It ships no runtime files (the registry is vendored at `project
		// init`); installing it means injecting the `openapi:` block into
		// codegen.config.yaml. Short-circuit the full runtime-copy flow.
		if (desc.name === 'openapi-config') {
			return this.executeOpenApiConfig(ctx);
		}

		// #287: auth-integrations is vendored from `examples/auth-integrations/`,
		// not from `runtime/subsystems/`. The shape is so different
		// (full-file copies of adapters + entity yaml; no ports/backends
		// dance) that it short-circuits the `copyRuntime` flow entirely.
		// Same parallel structure as `executeOpenApiConfig`.
		if (desc.name === 'auth-integrations') {
			return this.executeAuthIntegrations(ctx);
		}

		// ID-1: identity vendors its runtime, three entity YAMLs, its config block and the principal source itself.
		if (desc.name === 'identity') {
			return this.executeIdentity(ctx);
		}

		// ADR-037: in `runtime: package` mode the subsystem runtime lives in the
		// published package — there is NOTHING to vendor into
		// `src/shared/subsystems/`. Installing a subsystem reduces to: record it
		// under `subsystems.install`, inject the per-subsystem config block, and
		// regenerate the composition + schema barrels. Short-circuit the entire
		// `copyRuntime` + runtime-dependent scaffold flow (worker.ts, vendored
		// schema templates, .gitkeep, app.module.ts TODOs — all of which assume
		// a vendored tree). Vendored mode falls through to the legacy path below
		// unchanged.
		if (resolveRuntimeMode(ctx.config) === 'package') {
			return this.executePackageMode(ctx, desc, backend);
		}

		const installed = await detectInstalledSubsystems(ctx);
		const already = installed.find((i) => i.name === desc.name);
		if (already && !this.force) {
			// The module file marks it installed, and the generated files come after it. A run that failed on one of them is
			// finished here, or the next migration would leave the subsystem's tables out without a word (SCHEMA-1, #348).
			let schemaEmitted: SubsystemName[] = [];
			if (!this.dryRun) {
				try {
					({ schemaEmitted } = await regenerateInstallBarrels(ctx, desc.name));
				} catch (err: unknown) {
					return reportRegenerationFailure('subsystem install', err);
				}
			}
			const warnings = configWarnings(ctx, desc.name, schemaEmitted);
			// GEN-0 (#652): the re-run a consumer makes on upgrade — name the
			// one-time worker.ts edit here too.
			const staleWorker = alreadyInstalledStaleWorker(desc.name, ctx);
			if (isJsonMode()) {
				printJson({
					command: 'subsystem install',
					subsystem: desc.name,
					status: 'already-installed',
					path: already.path,
					backend: already.backend,
					...(staleWorker ? { staleWorker } : {}),
					...(warnings.length > 0 ? { warnings } : {}),
				});
			} else {
				printInfo(`${desc.name} is already installed at ${already.path} (pass --force to reinstall, writing over the files it installed)`);
				if (staleWorker) printWarning(staleWorker);
				printMigrationHint(ctx, desc.name, schemaEmitted);
				for (const w of warnings) printWarning(w);
			}
			return 0;
		}

		const targetRoot = (this.target ? path.resolve(ctx.cwd, this.target) : projectLayout(ctx.cwd, ctx.config).subsystems);
		const subsystemTarget = path.join(targetRoot, desc.name);
		const source = subsystemSource(desc.name);

		if (!fs.existsSync(source)) {
			printError(`Runtime subsystem source missing: ${source}`);
			return 1;
		}

		if (!this.force) {
			const gitCheck = checkGitSafety([path.relative(ctx.cwd, subsystemTarget) || subsystemTarget], ctx.cwd);
			if (gitCheck.problem) {
				printError(gitCheck.problem);
				return 1;
			}
			if (gitCheck.inRepo && !gitCheck.clean) {
				// The usual cause is no edit at all: a vendored install brings the files it shares with another subsystem, which
				// stops that one's install until they are committed (events brings three of the bridge's).
				printError(
					`Uncommitted changes under ${subsystemTarget}. Codegen wrote the files in this folder, and an earlier install may ` +
						'have left them there. Commit them, or pass --force to overwrite them.',
				);
				return 1;
			}
		}

		if (!isJsonMode()) {
			printInfo(`target = ${path.relative(ctx.cwd, subsystemTarget) || subsystemTarget}`);
			printInfo(`backend = ${backend}`);
		}

		// The templates run before the runtime is copied: its module file is what marks the subsystem installed. So an
		// install whose template step failed stays "not installed", with nothing left behind for the git check to stop on,
		// and a plain re-run finishes it (SCHEMA-1, #348).
		const plan = SCAFFOLDS[desc.name];
		const scaffoldOptions = { json: isJsonMode(), forceConfig: this.forceConfig, backend };
		const copy = (dryRun: boolean) =>
			copyRuntime({
				sourceDir: source,
				targetDir: subsystemTarget,
				filter: rowFor('target.wiring', INSTALL_FILE_FILTER, targetWiring(configOrDefaults(ctx.config).target))(
					desc.name,
					backendFileFilter(backend, desc.name),
				),
				resolveDeps: true,
				runtimeRoot: runtimeRoot(),
				depsTargetRoot: path.resolve(targetRoot, '..'),
				dryRun,
				keepDependency: writtenByTemplate(installed.map((i) => i.name)),
			});
		const planned = [
			...(plan?.run(ctx.cwd, ctx.config, { ...scaffoldOptions, dryRun: true }).planned ?? []),
			...(await copy(true)).planned,
		];
		// A memory install of cache or the bridge has no schema file, so it brings no table.
		const leaf = vendoredLeafFile(desc.name);
		const bringsTables = leaf === null || planned.some((f) => f.endsWith(path.join(path.sep, leaf)));
		const refusal = bringsTables ? subsystemTableRefusal(ctx, desc.name) : null;
		if (refusal) return reportFailure('subsystem install', refusal);

		const restore = snapshot(planned);
		const scaffold = plan?.run(ctx.cwd, ctx.config, { ...scaffoldOptions, dryRun: this.dryRun }) ?? null;
		if (scaffold && !scaffold.ok) {
			restore();
			return reportFailure('subsystem install', scaffoldFailure(desc.name, scaffold));
		}

		let result: Awaited<ReturnType<typeof copyRuntime>>;
		try {
			result = await copy(this.dryRun);
		} catch (err: unknown) {
			restore();
			return reportFailure('subsystem install', notInstalled(desc.name, 'its runtime was not copied', err));
		}

		// Refresh the subsystem composition barrel (<generated>/subsystems.ts +
		// app-config.ts) so AppModule's `...SUBSYSTEM_MODULES` picks up the new
		// install on the next boot — from the config the scaffold above just
		// wrote (JOBS-1, #661). The app imports both: a failed regeneration
		// fails the install, naming the file (JOBS-0, #655). The schema barrel is
		// rewritten under every wiring: `<generated>/schema.ts` exports it (#348).
		let schemaEmitted: SubsystemName[] = [];
		if (!this.dryRun) {
			try {
				({ schemaEmitted } = await regenerateInstallBarrels(await this.loadInstallContext(), desc.name));
			} catch (err: unknown) {
				return reportRegenerationFailure('subsystem install', err);
			}
		}
		const warnings = configWarnings(ctx, desc.name, schemaEmitted);

		if (isJsonMode()) {
			printJson({
				command: 'subsystem install',
				...this.replacedJson(),
				subsystem: desc.name,
				backend,
				target: subsystemTarget,
				dryRun: this.dryRun,
				files: {
					written: result.written,
					updated: result.updated,
					unchanged: result.unchanged,
					planned: result.planned,
					dependencies: result.dependenciesCopied,
				},
				...(scaffold ? { scaffold } : {}),
				...(warnings.length > 0 ? { warnings } : {}),
			});
			return 0;
		}

		if (this.dryRun) {
			printInfo(`Dry run — ${result.planned.length} files would be written`);
			for (const p of result.planned) {
				console.log(`  ${theme.muted(icons.arrow)} ${path.relative(ctx.cwd, p) || p}`);
			}
			if (scaffold && scaffold.planned.length > 0) {
				printInfo(`${desc.name} scaffold — ${scaffold.planned.length} template targets`);
				for (const p of scaffold.planned) {
					console.log(`  ${theme.muted(icons.arrow)} ${path.relative(ctx.cwd, p) || p}`);
				}
			}
			return 0;
		}

		const total = result.written.length + result.updated.length + result.unchanged.length;
		printSuccess(
			`copied ${total} files (${result.written.length} new, ${result.updated.length} updated, ${result.unchanged.length} unchanged)`
		);
		if (result.dependenciesCopied.length > 0) {
			printInfo(`${result.dependenciesCopied.length} runtime dependencies copied`);
		}
		if (plan && scaffold) {
			printSuccess(plan.summary(ctx.cwd, scaffold));
			if (scaffold.staleWorker) printWarning(scaffold.staleWorker);
		}
		printSuccess(`${desc.name} subsystem installed with ${backend} backend.`);
		printMigrationHint(ctx, desc.name, schemaEmitted);
		for (const w of warnings) printWarning(w);

		if (patternStack) {
			const next = patternStackSubsystem(desc.name)?.nextStep;
			if (next) printInfo(next);
		} else if (desc.name === 'auth') {
			// #287: auth's forRoot shape is richer than `{ backend }` —
			// it takes encryptionKey, oauthStateStore, enableController,
			// redirectUriBase. The TODO appended to app.module.ts has the
			// full snippet; emit the next-steps block instead of the
			// generic forRoot hint.
			printInfo('auth subsystem installed.');
			printInfo('Next steps:');
			printInfo("  1. Provide an IUserContext adapter (your app's session/JWT scheme — req is typed `unknown`, narrow to your framework's Request inside the adapter).");
			printInfo('  2. Install the auth-integrations starter:  cdp subsystem install auth-integrations');
			printInfo('  3. Bind per-provider strategies into STRATEGY_REGISTRY (HubSpot, SFDC, Google, ...).');
			printInfo('  4. Configure provider client_id/client_secret in secrets/secrets.yaml.');
		} else {
			printInfo(appModuleWiringHint(desc.name, backend));
		}
		if (desc.name === 'integration' && !patternStack) {
			printInfo(
				`Per-entity: register ExecuteIntegrationUseCase + your IChangeSource/IIntegrationSink bindings in a feature module (see IntegrationModule docstring).`
			);
		}
		return 0;
	}

	/**
	 * ADR-037: package-mode install. The subsystem runtime lives in the
	 * published `@pattern-stack/codegen` package, so installing reduces to a
	 * config + barrel operation with NO file vendoring:
	 *
	 *   1. record the name under `subsystems.install` (the package-mode
	 *      source of truth for "installed");
	 *   2. inject the per-subsystem `<name>:` config block via the same Hygen
	 *      action vendored mode uses (the block is runtime-agnostic — it only
	 *      writes YAML, never code); cache/storage have no config block, so this
	 *      step is skipped for them;
	 *   3. regenerate the composition barrel (`<generated>/subsystems.ts`) and
	 *      the schema barrel (`<generated>/subsystems-schema.ts`) so AppModule's
	 *      `...SUBSYSTEM_MODULES` and drizzle-kit's schema pick up the new
	 *      install.
	 *
	 * The name in `subsystems.install` is what marks it installed, so a step that
	 * fails puts `codegen.config.yaml` back and a plain re-run finishes it (SCHEMA-1).
	 *
	 * Idempotent: a name already in `subsystems.install` is a no-op unless
	 * `--force` is passed (which still re-runs config-block injection under
	 * `--force-config` and always regenerates the barrels).
	 */
	private async executePackageMode(
		ctx: Context,
		desc: SubsystemDescriptor,
		backend: SubsystemBackend,
	): Promise<number> {
		const configPath = path.join(ctx.cwd, 'codegen.config.yaml');
		const installed = configuredSubsystemNames(
			ctx.config as Record<string, unknown> | null | undefined,
		);
		const already = installed.includes(desc.name);

		if (already && !this.force) {
			// GEN-0 (#652): the re-run a consumer makes on upgrade — name the
			// one-time worker.ts edit here too.
			const staleWorker = alreadyInstalledStaleWorker(desc.name, ctx);
			if (isJsonMode()) {
				printJson({
					command: 'subsystem install',
					subsystem: desc.name,
					runtime: 'package',
					status: 'already-installed',
					...(staleWorker ? { staleWorker } : {}),
				});
			} else {
				printInfo(
					`${desc.name} is already in subsystems.install (runtime: package — nothing to vendor). Pass --force to refresh the config block + barrels.`,
				);
				if (staleWorker) printWarning(staleWorker);
			}
			return 0;
		}

		// 1. config-block plan (skipped for cache/storage — no block).
		const configSubsystem = PACKAGE_CONFIG_BLOCK[desc.name];
		const configBlockOutcome = configSubsystem
			? planConfigBlockAction(configPath, configSubsystem.detector, this.forceConfig)
			: null;
		if (configBlockOutcome === 'parse-error') {
			return reportFailure('subsystem install', scaffoldFailure(desc.name, { ok: false, planned: [], configBlockOutcome }));
		}
		const refusal = subsystemTableRefusal(ctx, desc.name);
		if (refusal) return reportFailure('subsystem install', refusal);

		if (this.dryRun) {
			// #517: jobs additionally emits the consumer-owned scaffold (worker +
			// main-hook). List the planned consumer files so dry-run is honest.
			const jobsScaffoldDryRun =
				desc.name === 'jobs'
					? runJobsScaffold(ctx.cwd, ctx.config, {
							dryRun: true,
							json: isJsonMode(),
							forceConfig: this.forceConfig,
							skipConfigBlock: true,
						})
					: null;

			if (isJsonMode()) {
				printJson({
					command: 'subsystem install',
					...this.replacedJson(),
					subsystem: desc.name,
					runtime: 'package',
					dryRun: true,
					installList: already ? installed : [...installed, desc.name],
					configBlockOutcome,
					...(jobsScaffoldDryRun
						? { scaffold: jobsScaffoldDryRun }
						: {}),
				});
			} else {
				printInfo(`Dry run — runtime: package (no files vendored).`);
				if (!already) printInfo(`  would add '${desc.name}' to subsystems.install`);
				if (configBlockOutcome) {
					printInfo(`  ${desc.name} config block would be ${configBlockOutcome}`);
				}
				printInfo('  would regenerate <generated>/subsystems.ts + subsystems-schema.ts');
				if (jobsScaffoldDryRun?.planned?.length) {
					printInfo(
						`  jobs scaffold — ${jobsScaffoldDryRun.planned.length} template targets (worker + main.ts hook)`,
					);
					for (const p of jobsScaffoldDryRun.planned) {
						console.log(`  ${theme.muted(icons.arrow)} ${path.relative(ctx.cwd, p) || p}`);
					}
				}
			}
			return 0;
		}

		const restore = snapshot([configPath]);
		let code = 1;
		try {
			code = await this.writePackageInstall(ctx, desc, backend, configPath, configBlockOutcome);
			return code;
		} finally {
			if (code !== 0) restore();
		}
	}

	/** The package-mode install's writes, after the dry run: the config, the jobs files, the barrels. Returns the exit code. */
	private async writePackageInstall(
		ctx: Context,
		desc: SubsystemDescriptor,
		backend: SubsystemBackend,
		configPath: string,
		configBlockOutcome: ConfigBlockOutcome | null,
	): Promise<number> {
		const configSubsystem = PACKAGE_CONFIG_BLOCK[desc.name];

		// 2a. Ensure the name is recorded in subsystems.install.
		const installResult = ensureSubsystemInstalled(configPath, desc.name);
		if (installResult.outcome === 'parse-error') {
			return reportFailure(
				'subsystem install',
				'codegen.config.yaml is not valid YAML: refusing to update subsystems.install. Fix the YAML and re-run.',
			);
		}

		// 2b. Inject the per-subsystem config block (runtime-agnostic YAML).
		if (configSubsystem && configBlockOutcome) {
			const configResult = runConfigBlockAction({
				cwd: ctx.cwd,
				actionFolder: configSubsystem.actionFolder,
				configPath,
				subsystem: configSubsystem.detector,
				outcome: configBlockOutcome,
				json: isJsonMode(),
				backend,
				multiTenant: hasTenants(ctx),
			});
			if (!configResult.ok) {
				return reportFailure(
					'subsystem install',
					notInstalled(desc.name, 'its config block was not written', configResult.error ?? 'unknown error'),
				);
			}
		}

		// #517: jobs is the only subsystem with consumer-owned scaffold files in
		// package mode — `src/worker.ts` (the #516 mode-aware standalone worker)
		// and the embedded-mode guidance hook in `src/main.ts`. The config block
		// was already injected above (step 2b), so this scaffold pass emits ONLY those two files
		// (`skipConfigBlock: true` neutralises the scaffold's own config plan).
		// The worker's options live in the regenerated `<generated>/app-config.ts`
		// (GEN-0), never in the file itself. `unless_exists` on the worker + the
		// main-hook sentinel keep it idempotent.
		const refreshed = await this.loadInstallContext();
		const jobsScaffold =
			desc.name === 'jobs'
				? runJobsScaffold(ctx.cwd, refreshed.config, {
						dryRun: false,
						json: isJsonMode(),
						forceConfig: this.forceConfig,
						skipConfigBlock: true,
					})
				: null;
		if (jobsScaffold && !jobsScaffold.ok) {
			return reportFailure('subsystem install', scaffoldFailure(desc.name, jobsScaffold));
		}

		// 3. Regenerate both barrels from the freshly-written subsystems.install
		// + config block.
		let barrelEmitted: string[] = [];
		let schemaEmitted: SubsystemName[] = [];
		try {
			({ barrelEmitted, schemaEmitted } = await regenerateInstallBarrels(refreshed, desc.name));
		} catch (err: unknown) {
			return reportRegenerationFailure('subsystem install', err);
		}
		const warnings = configWarnings(refreshed, desc.name, schemaEmitted);

		if (isJsonMode()) {
			printJson({
				command: 'subsystem install',
				...this.replacedJson(),
				subsystem: desc.name,
				runtime: 'package',
				backend,
				vendored: false,
				installList: installResult.install,
				installOutcome: installResult.outcome,
				configBlockOutcome,
				barrelEmitted,
				schemaEmitted,
				...(jobsScaffold ? { scaffold: jobsScaffold } : {}),
				...(warnings.length > 0 ? { warnings } : {}),
			});
			return 0;
		}

		printSuccess(`${desc.name} installed (runtime: package — no files vendored).`);
		if (installResult.outcome === 'added') {
			printInfo(`Added '${desc.name}' to subsystems.install.`);
		}
		if (jobsScaffold) {
			// The consumer-owned files it emitted even though no runtime was vendored (none under pattern-stack).
			printSuccess(jobsScaffoldSummary(ctx.cwd, jobsScaffold.planned));
			if (jobsScaffold.staleWorker) printWarning(jobsScaffold.staleWorker);
		}
		printMigrationHint(refreshed, desc.name, schemaEmitted);
		for (const w of warnings) printWarning(w);
		if (isPatternStackWiring(configOrDefaults(refreshed.config).target)) {
			// No Nest subsystem barrel under pattern-stack (S-1): only the schema barrel was written.
			printInfo(`Regenerated <generated>/subsystems-schema.ts (${schemaEmitted.join(', ') || 'none'}).`);
			const next = patternStackSubsystem(desc.name)?.nextStep;
			if (next) printInfo(next);
			return 0;
		}
		printInfo(
			`Regenerated <generated>/subsystems.ts (${barrelEmitted.join(', ') || 'none'}) + subsystems-schema.ts (${schemaEmitted.join(', ') || 'none'}).`,
		);
		printInfo("Wire once (if not already): `import { SUBSYSTEM_MODULES } from './generated/subsystems'` into AppModule.");
		printInfo(appModuleWiringHint(desc.name, backend));
		return 0;
	}

	/**
	 * OPENAPI-4: install flow for the config-only `openapi-config`
	 * pseudo-subsystem.
	 *
	 * Nothing to copy — `src/shared/openapi/*` was already vendored by
	 * `codegen project init`. This method just invokes the
	 * `subsystem/openapi-config` Hygen action to inject the `openapi:`
	 * block into `codegen.config.yaml`, honoring the same `--force-config`
	 * semantics as jobs/events/integration/bridge.
	 */
	private async executeOpenApiConfig(ctx: Context): Promise<number> {
		const configPath = path.join(ctx.cwd, 'codegen.config.yaml');

		const outcome = planConfigBlockAction(configPath, 'openapi', this.forceConfig);
		if (outcome === 'parse-error') {
			printError(
				'codegen.config.yaml is not valid YAML: refusing to inject openapi config block. Fix the YAML and re-run.',
			);
			return 1;
		}

		if (this.dryRun) {
			if (isJsonMode()) {
				printJson({
					command: 'subsystem install',
					...this.replacedJson(),
					subsystem: 'openapi-config',
					dryRun: true,
					configBlockOutcome: outcome,
					planned: [configPath],
				});
			} else {
				printInfo(`Dry run — openapi config block would be ${outcome}`);
				console.log(`  ${theme.muted(icons.arrow)} ${path.relative(ctx.cwd, configPath) || configPath}`);
			}
			return 0;
		}

		const configResult = runConfigBlockAction({
			cwd: ctx.cwd,
			actionFolder: 'openapi-config',
			configPath,
			subsystem: 'openapi',
			outcome,
			json: isJsonMode(),
		});

		if (!configResult.ok) {
			printError(
				`openapi-config install failed: ${configResult.error ?? 'unknown error'}`,
			);
			return 1;
		}

		// CFG-1: main.ts reads `openapiConfig` from <generated>/app-config.ts,
		// never the YAML — regenerate it from the config just written. A failure
		// fails the install, naming the file (JOBS-0, #655).
		const written = loadCodegenConfig(configPath);
		try {
			writeAppConfig(projectLayout(ctx.cwd, written).generated, written);
		} catch (err: unknown) {
			return reportRegenerationFailure('subsystem install', err);
		}

		if (isJsonMode()) {
			printJson({
				command: 'subsystem install',
				...this.replacedJson(),
				subsystem: 'openapi-config',
				configBlockOutcome: outcome,
				configPath,
			});
			return 0;
		}

		printSuccess(`openapi config block ${outcome === 'skipped' ? 'already present' : 'installed'}.`);
		printInfo(
			'Install the peer dep: bun add @nestjs/swagger',
		);
		printInfo(
			`Swagger UI mounts at /docs once main.ts calls SwaggerModule.setup(...) — see OpenAPI in ${CONSUMER_SETUP_URL}`,
		);
		return 0;
	}

	/** ID-1: install identity (its runtime, three YAMLs, its config block, the principal source), per `IDENTITY_INSTALL`. */
	private async executeIdentity(ctx: Context): Promise<number> {
		const refusal = IDENTITY_INSTALL[targetWiring(configOrDefaults(ctx.config).target)];
		if (refusal) {
			printError(refusal);
			return 2;
		}
		const configPath = this.configPath ? path.resolve(ctx.cwd, this.configPath) : path.join(ctx.cwd, 'codegen.config.yaml');
		const result = await installIdentity(ctx, { force: this.force, dryRun: this.dryRun, configPath });
		// A workspace is a tenant, so the events and sync runs of an app that has them have to say whose they are.
		const tenants = turnTenantsOn(await this.loadInstallContext(), { dryRun: this.dryRun });
		if (!this.dryRun) {
			const refreshed = await this.loadInstallContext();
			if (tenants.some((t) => t.rewriteTable)) {
				const table = runEventsScaffold(ctx.cwd, refreshed.config, { dryRun: false, json: true, forceConfig: false, backend: 'drizzle' });
				if (!table.ok) return reportFailure('subsystem install', scaffoldFailure('events', table));
			}
			regenerateSubsystemSchemaBarrel({ ctx: refreshed });
		}
		const access: InstallAccessResult = await keepFromEveryone(await this.loadInstallContext(), 'identity', { dryRun: this.dryRun });
		if (isJsonMode()) {
			const ignored = this.forceConfig ? { forceConfig: 'ignored: the identity: block is not replaced' } : {};
			printJson({ command: 'subsystem install', subsystem: 'identity', dryRun: this.dryRun, ...result, access, tenants: tenants.flatMap((t) => (t.message ? [t.message] : [])), ...ignored });
			return 0;
		}
		for (const f of result.written) printInfo(`${this.dryRun ? 'would write' : 'wrote'} ${path.relative(ctx.cwd, f)}`);
		for (const f of result.skipped) printInfo(`kept ${path.relative(ctx.cwd, f)} (exists)`);
		if (this.forceConfig) printInfo('--force-config does nothing for identity: its `identity:` block is not replaced.');
		if (result.skipped.some((f) => f !== principalSourceFile(ctx))) {
			printInfo('--force replaces them, your edits included (the identity YAMLs too); only the principal source stays.');
		}
		for (const n of result.notes) printWarning(n);
		printSuccess('identity installed: workspaces, membership and the requester.');
		for (const t of tenants) if (t.message) printWarning(t.message);
		if (access.message) printInfo(access.message);
		const next = patternStackSubsystem('identity')?.nextStep;
		if (next) printInfo(next);
		return 0;
	}

	/**
	 * #287: install flow for the `auth-integrations` starter.
	 *
	 * Source is `examples/auth-integrations/`, NOT `runtime/subsystems/`,
	 * so this method short-circuits the `copyRuntime` flow. It vendors the
	 * adapters tree + the canonical `connection.yaml`, then invokes the
	 * `subsystem auth-integrations` Hygen action to append the
	 * `ConnectionsAuthModule` TODO to `app.module.ts`.
	 *
	 * Idempotent: pre-existing files are skipped unless `--force` is set.
	 */
	private async executeAuthIntegrations(ctx: Context): Promise<number> {
		const installed = await detectInstalledSubsystems(ctx);
		const already = installed.find((i) => i.name === 'auth-integrations');
		if (already && !this.force) {
			if (isJsonMode()) {
				printJson({
					command: 'subsystem install',
					subsystem: 'auth-integrations',
					status: 'already-installed',
					path: already.path,
					backend: already.backend,
				});
			} else {
				printInfo(
					`auth-integrations is already installed at ${already.path} (pass --force to reinstall, writing over your edits to its files and connection.yaml)`,
				);
			}
			return 0;
		}

		// S-2: the store encrypts with the `auth` system's key, so auth comes first.
		const patternStack = isPatternStackWiring(configOrDefaults(ctx.config).target);
		// `authInstalled` reads `subsystems.install` in package mode and the vendored tree otherwise.
		if (patternStack && !authInstalled(ctx)) {
			printError(
				'auth-integrations needs the auth subsystem under target.wiring: pattern-stack (the connection store encrypts ' +
					'with its key): run `codegen subsystem install auth` first.',
			);
			return 2;
		}

		const scaffold = runAuthIntegrationsScaffold(ctx.cwd, ctx.config, {
			dryRun: this.dryRun,
			json: isJsonMode(),
			force: this.force,
		});

		if (!scaffold.ok) {
			printError(
				`auth-integrations install failed: ${scaffold.error ?? 'unknown error'}`,
			);
			return 1;
		}
		const access = await keepFromEveryone(await this.loadInstallContext(), 'auth-integrations', { dryRun: this.dryRun });

		if (isJsonMode()) {
			printJson({
				command: 'subsystem install',
				subsystem: 'auth-integrations',
				dryRun: this.dryRun,
				planned: scaffold.planned,
				written: scaffold.written ?? [],
				skipped: scaffold.skipped ?? [],
				authModuleRegistered: scaffold.authModuleRegistered ?? false,
				access,
			});
			return 0;
		}

		if (this.dryRun) {
			printInfo(
				`Dry run — auth-integrations would vendor adapters + connection.yaml + append TODO`,
			);
			for (const p of scaffold.planned) {
				console.log(
					`  ${theme.muted(icons.arrow)} ${path.relative(ctx.cwd, p) || p}`,
				);
			}
			if (access.message) printInfo(access.message);
			return 0;
		}

		const writtenCount = scaffold.written?.length ?? 0;
		const skippedCount = scaffold.skipped?.length ?? 0;
		printSuccess(
			`auth-integrations starter vendored (${writtenCount} files written, ${skippedCount} skipped).`,
		);
		if (access.message) printInfo(access.message);

		if (patternStack) {
			printInfo(
				'Next: `codegen entity new --all` generates `connection` and writes the `connections` system ' +
					'(`<generated>/connections-system.ts`: the reader and token writer a refresh strategy takes, the grant ' +
					"sink, and the `ConnectionsService` facade), listed in `SYSTEMS`. Each provider's factory then takes the " +
					'store as its second argument.',
			);
			return 0;
		}

		if (scaffold.authModuleRegistered === false) {
			printWarning(
				'AuthModule.forRoot(...) not detected in app.module.ts. Run `codegen subsystem install auth`, then `codegen project upgrade-auth`: ConnectionsAuthModule takes ENCRYPTION_KEY from it.',
			);
		}

		printInfo('auth-integrations starter vendored.');
		printInfo('Next steps:');
		printInfo('  1. Run `cdp entity new connection` to scaffold the codegen layer (`<paths.modules_dir>/connections/connection.service`) the adapters import.');
		printInfo('  2. Ensure AuthModule.forRoot(...) is registered in AppModule (`codegen project upgrade-auth` adds it once auth is installed).');
		printInfo('  3. Wire ConnectionsAuthModule into AppModule (see TODO appended to app.module.ts).');
		return 0;
	}
}

// ---------------------------------------------------------------------------
// #121 (F13) — shared config-block action helpers
// ---------------------------------------------------------------------------

/**
 * Outcome of the config-block detection + intended CLI action. Surfaced on
 * every scaffold outcome so the top-level command can print a single
 * authoritative info/error message without re-reading the YAML.
 */
type ConfigBlockOutcome =
	/** Block missing — template will inject defaults. */
	| 'inject'
	/** Block present, `--force-config` NOT set — template skipped. */
	| 'skipped'
	/** Block present, `--force-config` set — stripped + re-injected. */
	| 'overwrite'
	/** YAML failed to parse — caller must bail with a clear error. */
	| 'parse-error';

/**
 * Detect config-block state + decide what the CLI will do with the config
 * action. Side-effect-free (read-only); the actual strip/write happens in
 * `runConfigBlockAction`.
 */
function planConfigBlockAction(
	configPath: string,
	subsystem: DetectorSubsystemName,
	forceConfig: boolean,
): ConfigBlockOutcome {
	// If there's no config file yet, there's nothing to detect — the template
	// will create it (Hygen's `inject: true, append: true` handles missing
	// targets for us on the codegen-config-*-block templates, because they
	// also write to an append-only target). Treat as 'inject'.
	if (!fs.existsSync(configPath)) {
		return 'inject';
	}

	const source = fs.readFileSync(configPath, 'utf-8');
	const state: ConfigBlockState = detectConfigBlock(source, subsystem);

	if (state === 'parse-error') return 'parse-error';
	if (state === 'missing') return 'inject';
	// state === 'present'
	return forceConfig ? 'overwrite' : 'skipped';
}

interface ConfigBlockActionInput {
	cwd: string;
	actionFolder:
		| 'jobs-config'
		| 'events-config'
		| 'integration-config'
		| 'bridge-config'
		| 'openapi-config'
		| 'observability-config'
		| 'auth-config';
	configPath: string;
	subsystem: DetectorSubsystemName;
	outcome: ConfigBlockOutcome;
	json: boolean;
	/**
	 * The installed backend, for the blocks that print it (events and integration): the pattern-stack system and the
	 * Nest module both read `backend:` from the block, so a memory install must not write `drizzle`.
	 */
	backend?: SubsystemBackend;
	/** The events or integration block's `multi_tenant:`: `true` in a project that has tenants (`hasTenants`). */
	multiTenant?: boolean;
}

interface ConfigBlockActionResult {
	ok: boolean;
	error?: string;
}

/**
 * Execute the planned config-block action. Emits user-facing info messages
 * (unless JSON mode is active) and invokes the dedicated Hygen action folder
 * when injection / overwrite is required.
 *
 * 'overwrite' path: we first strip the existing top-level block from the YAML
 * file, then invoke the same inject template. Hygen's `skip_if: "<name>:"`
 * then sees no match and appends fresh defaults. This is cleaner than trying
 * to teach Hygen to overwrite a block in place and keeps the template itself
 * a single inject mode.
 */
function runConfigBlockAction(
	input: ConfigBlockActionInput,
): ConfigBlockActionResult {
	switch (input.outcome) {
		case 'skipped': {
			if (!input.json) {
				printInfo(
					`Config block \`${input.subsystem}:\` already exists in codegen.config.yaml — kept as it is. (--force-config replaces it with the default one.)`,
				);
			}
			return { ok: true };
		}
		case 'overwrite': {
			if (!input.json) {
				printInfo(
					`--force-config: overwriting existing \`${input.subsystem}:\` block.`,
				);
			}
			// Strip then inject. Any error here is a bug (planConfigBlockAction
			// already confirmed the YAML parses), but guard anyway.
			try {
				const source = fs.readFileSync(input.configPath, 'utf-8');
				const stripped = stripConfigBlock(source, input.subsystem);
				writeRecorded(input.configPath, stripped, 'utf-8');
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return { ok: false, error: `strip failed: ${message}` };
			}
			return invokeConfigBlockHygen(input);
		}
		case 'inject': {
			return invokeConfigBlockHygen(input);
		}
		case 'parse-error': {
			// Should never reach here — the scaffold functions bail earlier.
			return {
				ok: false,
				error: 'codegen.config.yaml parse error (should have been handled upstream)',
			};
		}
	}
}

function invokeConfigBlockHygen(
	input: ConfigBlockActionInput,
): ConfigBlockActionResult {
	const result = invokeHygen({
		generator: 'subsystem',
		action: input.actionFolder,
		cwd: input.cwd,
		args: ['--configPath', input.configPath, ...(input.backend ? ['--backend', input.backend] : []), ...(input.multiTenant === undefined ? [] : ['--multiTenant', String(input.multiTenant)])],
		inherit: !input.json,
	});
	if (!result.ok) {
		return {
			ok: false,
			error: result.stderr?.trim() || 'hygen exited non-zero',
		};
	}
	return { ok: true };
}

// ---------------------------------------------------------------------------
// JOB-6 — jobs subsystem Hygen scaffold wiring
// ---------------------------------------------------------------------------

/** What a subsystem's scaffold (its templates and config block) did, or on a dry run would do. */
interface ScaffoldOutcome {
	ok: boolean;
	planned: string[];
	/** What it writes, for auth's success line: the app.module.ts hint only when there is an app.module.ts. */
	parts?: string[];
	error?: string;
	/** #121 (F13): surfaces the detector state so the CLI can print a single
	 * authoritative message and, on 'parse-error', fail the command. */
	configBlockOutcome?: ConfigBlockOutcome;
	/** GEN-0 (#652): the one-time edit an existing pre-GEN-0 `worker.ts` needs. */
	staleWorker?: string;
}

interface ScaffoldOptions {
	dryRun: boolean;
	json: boolean;
	forceConfig: boolean;
	backend: SubsystemBackend;
}

/** Why an install stops when its scaffold failed. Nothing it wrote marks the subsystem installed. */
function scaffoldFailure(name: SubsystemName, outcome: ScaffoldOutcome): string {
	return outcome.configBlockOutcome === 'parse-error'
		? `codegen.config.yaml is not valid YAML: refusing to inject ${name} config block. Fix the YAML and re-run.`
		: notInstalled(name, 'its templates failed', outcome.error ?? 'unknown error');
}

/** What a failed install says: nothing marks the subsystem installed, so running it again finishes it. */
function notInstalled(name: SubsystemName, what: string, cause: unknown): string {
	const reason = cause instanceof Error ? cause.message : String(cause);
	return `the ${name} subsystem was not installed: ${what} — ${reason}. Fix the cause and re-run \`codegen subsystem install ${name}\`.`;
}

/**
 * The generated files an install writes, from the config and the tree as they are now: `subsystems.ts` (with
 * `app-config.ts`), `subsystems-schema.ts`, which `schema.ts` exports under every wiring, and what the database is asked for
 * ({@link refreshDatabaseFiles}). Under pattern-stack also the
 * empty set the subsystem's system imports, so any command that writes the composition may run before the first
 * `entity new` (S-1); one already generated is kept. Throws a `GeneratedFileError` naming the file.
 */
async function regenerateInstallBarrels(
	ctx: Context,
	name: SubsystemName,
): Promise<{ barrelEmitted: string[]; schemaEmitted: SubsystemName[] }> {
	const generatedDir = projectLayout(ctx.cwd, ctx.config).generated;
	const { emitted: barrelEmitted } = await regenerateSubsystemBarrel({ ctx, generatedDir });
	const { emitted: schemaEmitted } = regenerateSubsystemSchemaBarrel({ ctx, generatedDir });
	await refreshDatabaseFiles(ctx);
	if (isPatternStackWiring(configOrDefaults(ctx.config).target)) patternStackSubsystem(name)?.afterInstall?.(ctx, generatedDir);
	return { barrelEmitted, schemaEmitted };
}

/** What an install says about the app's `drizzle.config.ts`: a file in it that would now be read twice (SCHEMA-1). */
function configWarnings(ctx: Context, name: SubsystemName, listed: readonly SubsystemName[]): string[] {
	const warning = listed.includes(name) ? drizzleConfigWarning(ctx) : null;
	return warning === null ? [] : [warning];
}

const isFile = (f: string) => fs.existsSync(f) && fs.statSync(f).isFile();

/** The files as they are now; the result puts them back (a file that wasn't there is removed). For a failed install. */
function snapshot(files: readonly string[]): () => void {
	const before = files.map((f) => [f, isFile(f) ? fs.readFileSync(f) : null] as const);
	return () => {
		for (const [file, content] of before) {
			const now = isFile(file) ? fs.readFileSync(file) : null;
			if (content === null) {
				if (now !== null) removeRecorded(file);
				// One the run never changed is left alone: it may be the very file that couldn't be written.
			} else if (now === null || !now.equals(content)) writeRecorded(file, content);
		}
	};
}

/**
 * What an install of a subsystem with tables says next (#348): nothing to wire, a migration to run. A `schema.ts` that
 * doesn't export the subsystems' tables (an older version wrote it, or there is none yet) is `entity new`'s to write, so
 * it says to run that first: until then the migration would leave these tables out.
 */
function printMigrationHint(ctx: Context, name: SubsystemName, listed: readonly SubsystemName[]): void {
	if (!listed.includes(name)) return;
	const { generated } = projectLayout(ctx.cwd, ctx.config);
	const schema = path.relative(ctx.cwd, path.join(generated, `${SCHEMA_MODULE}.ts`)).split(path.sep).join('/');
	const tables = SUBSYSTEM_TABLES[name]!.tables.join(', ');
	printInfo(
		schemaExportsSubsystems(generated)
			? `Run your migration: its tables (${tables}) are in ${schema}.`
			: `Run \`codegen entity new --all\`, which puts its tables (${tables}) in ${schema}, then your migration.`,
	);
}

function jobsLocals(cwd: string, config: Context['config']): JobsScaffoldLocals {
	return resolveJobsScaffoldLocals({
		cwd,
		config,
		fileExists: (p: string) => fs.existsSync(p),
		// Anything else at the path is the templates' to fail on, with a reason.
		readFile: (p: string) => (isFile(p) ? fs.readFileSync(p, 'utf-8') : null),
	});
}

/**
 * GEN-0 (#652): `worker.ts` is emit-once, so an existing one is never
 * rewritten; name the one-time edit when it still bakes its options.
 */
function jobsStaleWorker(cwd: string, locals: JobsScaffoldLocals): string | undefined {
	if (!locals.workerExists) return undefined;
	const content = fs.readFileSync(locals.workerPath, 'utf-8');
	return (
		staleWorkerNotice(content, path.relative(cwd, locals.workerPath)) ?? undefined
	);
}

/** The stale-worker notice for an "already installed" early exit — jobs only. */
function alreadyInstalledStaleWorker(subsystem: string, ctx: Context): string | undefined {
	return subsystem === 'jobs' ? jobsStaleWorker(ctx.cwd, jobsLocals(ctx.cwd, ctx.config)) : undefined;
}

/**
 * What the jobs install writes besides its config block, per `target.wiring` (J-1). Nest: `worker.ts`, the `main.ts`
 * hook, through the `subsystem/jobs` templates. Pattern-stack: nothing, since the composition's `jobs` system starts the
 * executor. The job tables need no file here: `subsystems-schema.ts` exports the package's own.
 */
interface JobsScaffoldRow {
	appFiles(locals: ReturnType<typeof jobsLocals>): string[];
	runsTemplates: boolean;
	staleWorker(cwd: string, locals: ReturnType<typeof jobsLocals>): string | undefined;
}

const JOBS_SCAFFOLD: Readonly<Record<TargetWiring, JobsScaffoldRow>> = {
	nest: {
		appFiles: (locals) => [...(!locals.workerExists ? [locals.workerPath] : []), locals.mainTsPath],
		runsTemplates: true,
		staleWorker: (cwd, locals) => jobsStaleWorker(cwd, locals),
	},
	'pattern-stack': {
		appFiles: () => [],
		runsTemplates: false,
		staleWorker: () => undefined,
	},
};

/**
 * The jobs scaffold's success line, from the files it planned and wrote, never a fixed list: under pattern-stack the
 * `jobs` system starts the executor, so there is no worker.ts or main.ts hook to name (review #984).
 */
export function jobsScaffoldSummary(cwd: string, planned: readonly string[]): string {
	const files = planned.map((abs) => path.relative(cwd, abs));
	return files.length > 0
		? `jobs scaffold applied (${files.join(', ')})`
		: 'jobs scaffold: nothing to write (the jobs system starts the executor; the config block was already in place)';
}

export function runJobsScaffold(
	cwd: string,
	config: Context['config'],
	opts: Omit<ScaffoldOptions, 'backend'> & {
		/**
		 * #517 — when true, this scaffold does NOT plan or execute the jobs
		 * config-block action. Package mode (`executePackageMode`) owns the
		 * config-block injection (step 2b) and reloads the context before calling
		 * here, so re-running `planConfigBlockAction` + `runConfigBlockAction`
		 * would inject the block a second time (or print a redundant "already
		 * exists" message). The vendored path leaves this unset and keeps owning
		 * the config block here.
		 */
		skipConfigBlock?: boolean;
	},
): ScaffoldOutcome {
	const locals = jobsLocals(cwd, config);
	const scaffold = rowFor('target.wiring', JOBS_SCAFFOLD, targetWiring(configOrDefaults(config).target));

	// Files the jobs templates will target (used by --dry-run output and
	// JSON reporting). Ordering matches the template set.
	const planned: string[] = [
		...scaffold.appFiles(locals),
		...(opts.skipConfigBlock ? [] : [locals.configPath]),
	];

	const staleWorker = scaffold.staleWorker(cwd, locals);

	// #121 (F13): inspect the user's codegen.config.yaml BEFORE we invoke the
	// main scaffold so a parse-error aborts early. The main scaffold
	// (`subsystem/jobs`) no longer emits the config block — that lives in
	// `subsystem/jobs-config` and is invoked conditionally below. #517: in
	// package mode the caller already handled the config block, so skip the plan
	// entirely (no parse-error re-check, no second injection).
	const configBlockOutcome = opts.skipConfigBlock
		? undefined
		: planConfigBlockAction(locals.configPath, 'jobs', opts.forceConfig);

	if (configBlockOutcome === 'parse-error') {
		// Caller surfaces the user-facing error; bail before any writes.
		return { ok: false, planned, configBlockOutcome };
	}

	if (opts.dryRun) {
		return { ok: true, planned, configBlockOutcome, staleWorker };
	}

	const result = scaffold.runsTemplates
		? invokeHygen({
				generator: 'subsystem',
				action: 'jobs',
				cwd,
				args: localsToHygenArgs(locals),
				// Suppress Hygen stdout in JSON mode so it doesn't corrupt the JSON output.
				inherit: !opts.json,
			})
		: { ok: true as const, stderr: undefined };

	if (!result.ok) {
		return {
			ok: false,
			planned,
			error: result.stderr?.trim() || 'hygen exited non-zero',
			configBlockOutcome,
		};
	}

	// #517: package mode already injected the config block (executePackageMode
	// step 2b) before reloading the context and calling here, so skip the
	// duplicate injection. Vendored mode runs it as a separate Hygen invocation
	// targeting the dedicated `subsystem/jobs-config` folder.
	if (!opts.skipConfigBlock && configBlockOutcome) {
		const configResult = runConfigBlockAction({
			cwd,
			actionFolder: 'jobs-config',
			configPath: locals.configPath,
			subsystem: 'jobs',
			outcome: configBlockOutcome,
			json: opts.json,
		});

		if (!configResult.ok) {
			return {
				ok: false,
				planned,
				error: configResult.error,
				configBlockOutcome,
			};
		}
	}

	return { ok: true, planned, configBlockOutcome, staleWorker };
}

// ---------------------------------------------------------------------------
// EVT-8 — events subsystem Hygen scaffold wiring
// ---------------------------------------------------------------------------

function runEventsScaffold(
	cwd: string,
	config: Context['config'],
	opts: ScaffoldOptions,
): ScaffoldOutcome {
	const configPath = path.resolve(cwd, 'codegen.config.yaml');

	// #121 (F13): inspect config BEFORE invoking the main scaffold. Main
	// scaffold no longer emits the config block — `subsystem/events-config`
	// handles that under CLI control. The table and the block are written from
	// one answer: does an event name its tenant?
	const configBlockOutcome = planConfigBlockAction(configPath, 'events', opts.forceConfig);
	const locals = resolveEventsScaffoldLocals({
		cwd,
		config,
		newBlock: configBlockOutcome === 'skipped' ? null : hasTenants({ cwd, config }),
		fileExists: (p: string) => fs.existsSync(p),
	});

	// Files the events templates will target (used by --dry-run output and
	// JSON reporting). Ordering matches the template set.
	const planned: string[] = [
		locals.configPath,
		locals.schemaPath,
		locals.generatedKeepPath,
	];

	if (configBlockOutcome === 'parse-error') {
		return { ok: false, planned, configBlockOutcome };
	}

	if (opts.dryRun) {
		return { ok: true, planned, configBlockOutcome };
	}

	const result = invokeHygen({
		generator: 'subsystem',
		action: 'events',
		cwd,
		args: eventsLocalsToHygenArgs(locals),
		// Suppress Hygen stdout in JSON mode so it doesn't corrupt the JSON output.
		inherit: !opts.json,
	});

	if (!result.ok) {
		return {
			ok: false,
			planned,
			error: result.stderr?.trim() || 'hygen exited non-zero',
			configBlockOutcome,
		};
	}

	const configResult = runConfigBlockAction({
		cwd,
		actionFolder: 'events-config',
		configPath: locals.configPath,
		subsystem: 'events',
		outcome: configBlockOutcome,
		json: opts.json,
		backend: opts.backend,
		multiTenant: locals.multiTenant,
	});

	if (!configResult.ok) {
		return {
			ok: false,
			planned,
			error: configResult.error,
			configBlockOutcome,
		};
	}

	return { ok: true, planned, configBlockOutcome };
}

// ---------------------------------------------------------------------------
// SYNC-7 — integration subsystem Hygen scaffold wiring
// ---------------------------------------------------------------------------

function runIntegrationScaffold(
	cwd: string,
	config: Context['config'],
	opts: ScaffoldOptions,
): ScaffoldOutcome {
	const locals = resolveIntegrationScaffoldLocals({
		cwd,
		config,
		fileExists: (p: string) => fs.existsSync(p),
	});

	// Files the integration templates will target (used by --dry-run output and
	// JSON reporting). Ordering matches the template set. No generated/
	// entry — integration ships no codegen artifacts (see
	// integration-scaffold-locals.ts docstring).
	const planned: string[] = [
		locals.configPath,
		locals.schemaPath,
	];

	// #121 (F13): inspect config BEFORE invoking the main scaffold. Main
	// scaffold no longer emits the config block — `subsystem/integration-config`
	// handles that under CLI control.
	const configBlockOutcome = planConfigBlockAction(
		locals.configPath,
		'integration',
		opts.forceConfig,
	);

	if (configBlockOutcome === 'parse-error') {
		return { ok: false, planned, configBlockOutcome };
	}

	if (opts.dryRun) {
		return { ok: true, planned, configBlockOutcome };
	}

	const result = invokeHygen({
		generator: 'subsystem',
		action: 'integration',
		cwd,
		args: integrationLocalsToHygenArgs(locals),
		// Suppress Hygen stdout in JSON mode so it doesn't corrupt the JSON output.
		inherit: !opts.json,
	});

	if (!result.ok) {
		return {
			ok: false,
			planned,
			error: result.stderr?.trim() || 'hygen exited non-zero',
			configBlockOutcome,
		};
	}

	const configResult = runConfigBlockAction({
		cwd,
		actionFolder: 'integration-config',
		configPath: locals.configPath,
		subsystem: 'integration',
		outcome: configBlockOutcome,
		json: opts.json,
		backend: opts.backend,
		multiTenant: hasTenants({ cwd, config }),
	});

	if (!configResult.ok) {
		return {
			ok: false,
			planned,
			error: configResult.error,
			configBlockOutcome,
		};
	}

	return { ok: true, planned, configBlockOutcome };
}

// ---------------------------------------------------------------------------
// BRIDGE-9 — bridge subsystem Hygen scaffold wiring
// ---------------------------------------------------------------------------

function runBridgeScaffold(
	cwd: string,
	config: Context['config'],
	opts: Omit<ScaffoldOptions, 'backend'>,
): ScaffoldOutcome {
	const locals = resolveBridgeScaffoldLocals({
		cwd,
		config,
		fileExists: (p: string) => fs.existsSync(p),
	});

	// Planned files: only the .gitkeep + config block. Schema flows through
	// `copyRuntime` (no template). See bridge-scaffold-locals.ts docstring.
	const planned: string[] = [
		locals.configPath,
		locals.generatedKeepPath,
	];

	const configBlockOutcome = planConfigBlockAction(
		locals.configPath,
		'bridge',
		opts.forceConfig,
	);

	if (configBlockOutcome === 'parse-error') {
		return { ok: false, planned, configBlockOutcome };
	}

	if (opts.dryRun) {
		return { ok: true, planned, configBlockOutcome };
	}

	const result = invokeHygen({
		generator: 'subsystem',
		action: 'bridge',
		cwd,
		args: bridgeLocalsToHygenArgs(locals),
		inherit: !opts.json,
	});

	if (!result.ok) {
		return {
			ok: false,
			planned,
			error: result.stderr?.trim() || 'hygen exited non-zero',
			configBlockOutcome,
		};
	}

	const configResult = runConfigBlockAction({
		cwd,
		actionFolder: 'bridge-config',
		configPath: locals.configPath,
		subsystem: 'bridge',
		outcome: configBlockOutcome,
		json: opts.json,
	});

	if (!configResult.ok) {
		return {
			ok: false,
			planned,
			error: configResult.error,
			configBlockOutcome,
		};
	}

	return { ok: true, planned, configBlockOutcome };
}

// ---------------------------------------------------------------------------
// OBS-7 — observability subsystem Hygen scaffold wiring
// ---------------------------------------------------------------------------

function runObservabilityScaffold(
	cwd: string,
	_config: Context['config'],
	opts: Omit<ScaffoldOptions, 'backend'>,
): ScaffoldOutcome {
	// The scaffold is the `observability:` config block alone (#668): no
	// schema, no worker, no generated/ (combiner subsystem — ADR-025), and no
	// hygen action — the barrel composes the module.
	const configPath = path.resolve(cwd, 'codegen.config.yaml');
	const planned: string[] = [configPath];

	const configBlockOutcome = planConfigBlockAction(
		configPath,
		'observability',
		opts.forceConfig,
	);

	if (configBlockOutcome === 'parse-error') {
		return { ok: false, planned, configBlockOutcome };
	}

	if (opts.dryRun) {
		return { ok: true, planned, configBlockOutcome };
	}

	const configResult = runConfigBlockAction({
		cwd,
		actionFolder: 'observability-config',
		configPath,
		subsystem: 'observability',
		outcome: configBlockOutcome,
		json: opts.json,
	});

	if (!configResult.ok) {
		return {
			ok: false,
			planned,
			error: configResult.error,
			configBlockOutcome,
		};
	}

	return { ok: true, planned, configBlockOutcome };
}

// ---------------------------------------------------------------------------
// #287 — auth subsystem Hygen scaffold wiring
// ---------------------------------------------------------------------------

function runAuthScaffold(
	cwd: string,
	config: Context['config'],
	opts: Omit<ScaffoldOptions, 'backend'>,
): ScaffoldOutcome {
	const locals = resolveAuthScaffoldLocals({
		cwd,
		config,
	});

	// Files the auth templates will target (used by --dry-run output and
	// JSON reporting). Ordering matches the template set: schema first
	// (sole emitter — see backendFileFilter), then config block, then
	// app.module.ts TODO, then .env.config.
	const planned: string[] = [
		locals.schemaPath,
		locals.configPath,
		...(locals.appModuleHook ? [locals.appModulePath] : []),
		locals.envConfigPath,
	];
	const parts = ['schema', 'config block', ...(locals.appModuleHook ? ['app.module.ts hint'] : []), '.env.config key'];

	const configBlockOutcome = planConfigBlockAction(
		locals.configPath,
		'auth',
		opts.forceConfig,
	);

	if (configBlockOutcome === 'parse-error') {
		return { ok: false, planned, parts, configBlockOutcome };
	}

	if (opts.dryRun) {
		return { ok: true, planned, parts, configBlockOutcome };
	}

	// Hygen's `inject: append:` requires the target to exist. `.env.config`
	// almost certainly does NOT exist on a fresh `project init` — touch it
	// here so the inject lands. (codegen.config.yaml + app.module.ts both
	// land via `project init`, but `.env.config` is auth-subsystem-specific.)
	if (!fs.existsSync(locals.envConfigPath)) {
		fs.mkdirSync(path.dirname(locals.envConfigPath), { recursive: true });
		writeRecorded(locals.envConfigPath, '', 'utf-8');
	}

	const result = invokeHygen({
		generator: 'subsystem',
		action: 'auth',
		cwd,
		args: authLocalsToHygenArgs(locals),
		inherit: !opts.json,
	});

	if (!result.ok) {
		return {
			ok: false,
			planned,
			parts,
			error: result.stderr?.trim() || 'hygen exited non-zero',
			configBlockOutcome,
		};
	}

	const configResult = runConfigBlockAction({
		cwd,
		actionFolder: 'auth-config',
		configPath: locals.configPath,
		subsystem: 'auth',
		outcome: configBlockOutcome,
		json: opts.json,
	});

	if (!configResult.ok) {
		return {
			ok: false,
			planned,
			parts,
			error: configResult.error,
			configBlockOutcome,
		};
	}

	return { ok: true, planned, parts, configBlockOutcome };
}

/**
 * What a vendored install writes beside the runtime copy, per subsystem, and the line that says so. A subsystem with no
 * row (cache, storage) has no templates and no config block.
 *
 *   - jobs (JOB-6): worker.ts, the main.ts hook and the `jobs:` block.
 *   - events (EVT-8): the `events:` block, the tenancy-aware outbox schema, and `generated/.gitkeep`.
 *   - integration (SYNC-7): the `integration:` block and the tenancy-aware audit schema.
 *   - bridge (BRIDGE-9): the `bridge:` block and `generated/.gitkeep`; its schema ships via `copyRuntime` (`tenant_id` is
 *     unconditional there: multi-tenancy is a runtime concern, not a schema branch).
 *   - observability (OBS-7): the `observability:` block alone (ADR-025, #668).
 *   - auth (#287): the `auth_oauth_state` schema, the `auth:` block, the app.module.ts TODO and the `.env.config` names.
 */
const SCAFFOLDS: Partial<
	Record<
		SubsystemName,
		{
			run(cwd: string, config: Context['config'], opts: ScaffoldOptions): ScaffoldOutcome;
			summary(cwd: string, outcome: ScaffoldOutcome): string;
		}
	>
> = {
	jobs: { run: runJobsScaffold, summary: (cwd, o) => jobsScaffoldSummary(cwd, o.planned) },
	events: { run: runEventsScaffold, summary: () => 'events scaffold applied (config block, schema, generated/.gitkeep)' },
	integration: { run: runIntegrationScaffold, summary: () => 'integration scaffold applied (config block, schema)' },
	bridge: { run: runBridgeScaffold, summary: () => 'bridge scaffold applied (config block, generated/.gitkeep)' },
	observability: { run: runObservabilityScaffold, summary: () => 'observability scaffold applied (config block)' },
	auth: { run: runAuthScaffold, summary: (_cwd, o) => `auth scaffold applied (${(o.parts ?? []).join(', ')})` },
};

// ---------------------------------------------------------------------------
// #287 — auth-integrations starter vendor flow
// ---------------------------------------------------------------------------

/**
 * Resolve the on-disk root of the bundled `examples/auth-integrations`
 * starter. Mirrors `runtimeRoot()`'s dev-vs-published-tarball logic:
 * dev source has the directory at the package root; the published tarball
 * mirrors it under `dist/examples/auth-integrations/`.
 */
function authIntegrationsExamplesRoot(): string {
	const pkgRoot = path.resolve(import.meta.dirname, '..', '..', '..');
	const topLevel = path.join(pkgRoot, 'examples', 'auth-integrations');
	if (fs.existsSync(topLevel)) return topLevel;
	return path.join(pkgRoot, 'dist', 'examples', 'auth-integrations');
}

interface AuthIntegrationsCopyResult {
	written: string[];
	skipped: string[];
}

/**
 * Recursively copy `srcDir` → `destDir`. Idempotent: existing files are
 * skipped unless `force` is true. Returns the lists of copied vs skipped
 * absolute destination paths.
 *
 * Optional `transform` rewrites file contents on copy (used by the
 * auth-integrations install to point the starter's auth imports at the
 * app's auth subsystem). Binary files are left as-is — `transform`
 * is only invoked for `.ts`/`.tsx` files.
 */
function copyTreeIdempotent(
	srcDir: string,
	destDir: string,
	force: boolean,
	transform?: (content: string, destPath: string) => string,
	/** A file (by name) not to copy: under pattern-stack the starter's Nest module (S-2). */
	skip: (name: string) => boolean = () => false,
): AuthIntegrationsCopyResult {
	const written: string[] = [];
	const skipped: string[] = [];

	const walk = (src: string, dest: string): void => {
		const entries = fs.readdirSync(src, { withFileTypes: true });
		for (const entry of entries) {
			const srcPath = path.join(src, entry.name);
			const destPath = path.join(dest, entry.name);
			if (entry.isDirectory()) {
				fs.mkdirSync(destPath, { recursive: true });
				walk(srcPath, destPath);
				continue;
			}
			if (!entry.isFile()) continue;
			if (skip(entry.name)) continue;
			if (fs.existsSync(destPath) && !force) {
				skipped.push(destPath);
				continue;
			}
			fs.mkdirSync(path.dirname(destPath), { recursive: true });
			const isTextSource =
				transform && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'));
			if (isTextSource && transform) {
				const raw = fs.readFileSync(srcPath, 'utf-8');
				writeRecorded(destPath, transform(raw, destPath), 'utf-8');
			} else {
				copyRecorded(srcPath, destPath);
			}
			written.push(destPath);
		}
	};

	if (!fs.existsSync(srcDir)) return { written, skipped };
	fs.mkdirSync(destDir, { recursive: true });
	walk(srcDir, destDir);
	return { written, skipped };
}

/**
 * The starter's sources name the auth subsystem by this specifier, which no app can resolve: the package's `exports` map
 * has no entry for a folder. The install rewrites it to `AuthIntegrationsInstall.authImport`.
 */
const AUTH_BARE_IMPORT_RE =
	/(['"])@pattern-stack\/codegen\/runtime\/subsystems\/auth\1/g;

/**
 * The starter's other runtime import: `Access`, which its facade asks with (ACCESS-2c-2). It has to be the copy the app's
 * generated services use, because the requester it reads is that copy's.
 */
const ACCESS_BARE_IMPORT = '@pattern-stack/codegen/runtime/access/index';
const ACCESS_BARE_IMPORT_RE = new RegExp(`(['"])${ACCESS_BARE_IMPORT}\\1`, 'g');

/** The specifier a starter file (`destPath`) imports the auth subsystem by, or `Access`. */
type StarterImport = (destPath: string, subsystemsRoot: string) => string;

/** Relative to the vendored auth folder, so it holds for any `paths.modules_dir`. */
const vendoredAuth =
	(...entry: string[]): StarterImport =>
	(destPath, subsystemsRoot) =>
		importSpecifier(destPath, path.join(subsystemsRoot, 'auth', ...entry));

/** Where `Access` comes from, by runtime mode: as written in the starter, or the vendored runtime's. */
const ACCESS_IMPORT: Readonly<Record<RuntimeMode, StarterImport>> = {
	package: () => ACCESS_BARE_IMPORT,
	vendored: (destPath, subsystemsRoot) => importSpecifier(destPath, path.join(path.dirname(subsystemsRoot), 'access', 'index')),
};

/** How the auth-integrations starter installs under each wiring (S-2). */
interface AuthIntegrationsInstall {
	/** Starter files not vendored: under pattern-stack the Nest module (the composition writes the `connections` system). */
	skip: ReadonlySet<string>;
	/**
	 * Where the starter's imports point, by runtime mode: where the rest of the app takes auth from, or they reach a
	 * folder that isn't there (package mode vendors none).
	 */
	authImport: Readonly<Record<RuntimeMode, StarterImport>>;
	/** Whether the install adds the app.module.ts TODO (a pattern-stack project has no app.module.ts). */
	appModuleTodo: boolean;
}

const AUTH_INTEGRATIONS_INSTALL: Readonly<Record<TargetWiring, AuthIntegrationsInstall>> = {
	nest: {
		skip: new Set(),
		authImport: { package: () => subsystemsImport('package', 'auth'), vendored: vendoredAuth() },
		appModuleTodo: true,
	},
	// The Nest-free entry, `auth/core`: the vendored `index.ts` isn't there.
	'pattern-stack': {
		skip: new Set([CONNECTIONS_AUTH_MODULE_FILE]),
		authImport: { package: () => subsystemCoreImport('package', 'auth'), vendored: vendoredAuth('core') },
		appModuleTodo: false,
	},
};

interface AuthIntegrationsScaffoldOutcome {
	ok: boolean;
	planned: string[];
	error?: string;
	written?: string[];
	skipped?: string[];
	authModuleRegistered?: boolean;
}

function runAuthIntegrationsScaffold(
	cwd: string,
	config: Context['config'],
	opts: { dryRun: boolean; json: boolean; force: boolean },
): AuthIntegrationsScaffoldOutcome {
	const locals = resolveAuthIntegrationsScaffoldLocals({
		cwd,
		config,
		fileExists: (p: string) => fs.existsSync(p),
		readFile: (p: string) =>
			fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : null,
	});

	const install = rowFor('target.wiring', AUTH_INTEGRATIONS_INSTALL, targetWiring(configOrDefaults(config).target));
	const examplesRoot = authIntegrationsExamplesRoot();
	if (!fs.existsSync(examplesRoot)) {
		return {
			ok: false,
			planned: [],
			error: `auth-integrations starter source missing: ${examplesRoot}`,
		};
	}

	const adaptersSrc = path.join(examplesRoot, 'runtime', 'connections');
	// #303 fix #5: vendor next to the codegen-emitted entity module under
	// `<vendorRoot>/connections/` (default `<backendSrc>/modules/connections/`),
	// NOT under a separate `shared/` tree.
	const adaptersDest = path.join(locals.vendorRoot, 'connections');
	const connectionYamlSrc = path.join(
		examplesRoot,
		'definitions',
		'entities',
		'connection.yaml',
	);
	const connectionYamlDest = locals.definitionsPath;

	const planned: string[] = [
		adaptersDest,
		connectionYamlDest,
		...(install.appModuleTodo ? [locals.appModulePath] : []),
	];

	if (opts.dryRun) {
		return {
			ok: true,
			planned,
			authModuleRegistered: locals.authModuleRegistered,
		};
	}

	// Vendor the adapters tree, its imports pointed at this app's auth subsystem and `Access`.
	const subsystemsRoot = projectLayout(cwd, config).subsystems;
	const authImport = rowFor('runtime mode', install.authImport, resolveRuntimeMode(config));
	const accessImport = rowFor('runtime mode', ACCESS_IMPORT, resolveRuntimeMode(config));
	const adapterCopy = copyTreeIdempotent(
		adaptersSrc,
		adaptersDest,
		opts.force,
		(content, destPath) =>
			content
				.replace(AUTH_BARE_IMPORT_RE, (_match, quote: string) => `${quote}${authImport(destPath, subsystemsRoot)}${quote}`)
				.replace(ACCESS_BARE_IMPORT_RE, (_match, quote: string) => `${quote}${accessImport(destPath, subsystemsRoot)}${quote}`),
		(name) => install.skip.has(name),
	);

	// Vendor the connection.yaml.
	let yamlWritten = false;
	let yamlSkipped = false;
	try {
		if (fs.existsSync(connectionYamlDest) && !opts.force) {
			yamlSkipped = true;
		} else if (fs.existsSync(connectionYamlSrc)) {
			fs.mkdirSync(path.dirname(connectionYamlDest), { recursive: true });
			copyRecorded(connectionYamlSrc, connectionYamlDest);
			yamlWritten = true;
		}
	} catch (err) {
		return {
			ok: false,
			planned,
			error: `failed to vendor connection.yaml: ${
				err instanceof Error ? err.message : String(err)
			}`,
			authModuleRegistered: locals.authModuleRegistered,
		};
	}

	// S-2: a pattern-stack project has no app.module.ts; the composition writes the `connections` system.
	if (!install.appModuleTodo) {
		return {
			ok: true,
			planned,
			written: adapterCopy.written.concat(yamlWritten ? [connectionYamlDest] : []),
			skipped: adapterCopy.skipped.concat(yamlSkipped ? [connectionYamlDest] : []),
			authModuleRegistered: locals.authModuleRegistered,
		};
	}

	// Inject the app.module.ts TODO via Hygen.
	const result = invokeHygen({
		generator: 'subsystem',
		action: 'auth-integrations',
		cwd,
		args: authIntegrationsLocalsToHygenArgs(locals),
		inherit: !opts.json,
	});

	if (!result.ok) {
		return {
			ok: false,
			planned,
			error: result.stderr?.trim() || 'hygen exited non-zero',
			written: adapterCopy.written.concat(yamlWritten ? [connectionYamlDest] : []),
			skipped: adapterCopy.skipped.concat(yamlSkipped ? [connectionYamlDest] : []),
			authModuleRegistered: locals.authModuleRegistered,
		};
	}

	return {
		ok: true,
		planned,
		written: adapterCopy.written.concat(yamlWritten ? [connectionYamlDest] : []),
		skipped: adapterCopy.skipped.concat(yamlSkipped ? [connectionYamlDest] : []),
		authModuleRegistered: locals.authModuleRegistered,
	};
}

/**
 * How a consumer registers, by hand, the subsystems `SUBSYSTEM_MODULES` does
 * not compose (#663): the module the runtime actually exports and its real
 * `forRoot` shape. Named, never synthesised from the subsystem name — there is
 * no `JobsModule`. `openapi-config` and `auth-integrations` never reach it:
 * install and remove short-circuit both first.
 */
export const HAND_REGISTERED: Partial<
	Record<SubsystemName, { module: string; registration: (backend: SubsystemBackend) => string }>
> = {
	cache: { module: 'CacheModule', registration: (b) => `CacheModule.forRoot({ backend: '${b}' })` },
	storage: { module: 'StorageModule', registration: (b) => `StorageModule.forRoot({ backend: '${b}' })` },
	auth: {
		module: 'AuthModule',
		registration: () =>
			'AuthModule.forRoot({ encryptionKey, oauthStateStore, enableController, redirectUriBase })',
	},
};

/**
 * What an install tells the consumer about `AppModule` (#663). A composed
 * subsystem is wired by the regenerated barrel and configured by its config
 * block; saying "register it" would invite a second `forRoot`.
 */
export function appModuleWiringHint(name: SubsystemName, backend: SubsystemBackend): string {
	if (composesSubsystem(name)) {
		return `${name} is composed into SUBSYSTEM_MODULES by the regenerated <generated>/subsystems.ts (spread once into AppModule) and configured by its \`${name}:\` block in codegen.config.yaml — do not register it in app.module.ts.`;
	}
	const hand = HAND_REGISTERED[name];
	if (!hand) {
		throw new Error(`appModuleWiringHint: '${name}' is neither composed nor hand-registered`);
	}
	return `Register ${hand.registration(backend)} in your app.module.ts — SUBSYSTEM_MODULES does not compose ${name}.`;
}

// ---------------------------------------------------------------------------
// SubsystemListCommand
// ---------------------------------------------------------------------------

export class SubsystemListCommand extends Command {
	static paths = [['subsystem', 'list']];
	static usage = Command.Usage({
		description: 'List installed and available subsystems',
	});

	format = Option.String('--format', 'plain');
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	async execute(): Promise<number> {
		if (this.json || this.format === 'json') setJsonMode(true);
		const ctx = await loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});

		// #2: report the full present set so half-installed subsystems (a
		// directory carrying protocol/token stubs but no `<name>.module.ts`,
		// e.g. an events install that vendored bridge stubs) surface as
		// `incomplete`, not `installed`.
		const states = await detectSubsystemStates(ctx);
		const byName = new Map<string, InstalledSubsystem>();
		for (const i of states) byName.set(i.name, i);

		const rows = SUBSYSTEMS.map((s) => {
			const inst = byName.get(s.name);
			return {
				name: s.name,
				status: inst ? inst.status : 'available',
				backend: inst ? inst.backend : null,
				path: inst ? path.relative(ctx.cwd, inst.path) || inst.path : null,
			};
		});

		if (isJsonMode()) {
			printJson({ command: 'subsystem list', subsystems: rows });
			return 0;
		}

		const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
		console.log(
			theme.muted(`${pad('NAME', 10)}${pad('STATUS', 12)}${pad('BACKEND', 12)}PATH`)
		);
		for (const r of rows) {
			console.log(
				`${pad(r.name, 10)}${pad(r.status, 12)}${pad(r.backend ?? '—', 12)}${r.path ?? '—'}`
			);
		}
		return 0;
	}
}

// ---------------------------------------------------------------------------
// SubsystemRemoveCommand
// ---------------------------------------------------------------------------

/**
 * Subsystem removal.
 *
 * Scope (intentionally narrow): deletes the vendored
 * `<subsystems-root>/<name>/` directory and regenerates
 * `<generated>/subsystems.ts` and `subsystems-schema.ts` so the removed
 * subsystem drops out of `SUBSYSTEM_MODULES` and of the schema (its tables
 * leave with the next migration). Refused while an installed subsystem's
 * tables reference its own (the bridge's and events').
 *
 * Out of scope (would require parsing/rewriting consumer source):
 *   - The subsystem's `<name>:` block in `codegen.config.yaml`.
 *   - The `forRoot()` import + registration line in `app.module.ts`.
 *   - The shared runtime dependencies (types/drizzle.ts, constants/tokens.ts)
 *     that other subsystems may still need.
 *
 * The CLI prints a next-step pointing the user at the manual removal of
 * those — explicit + auditable beats a silent rewrite of YAML/TS.
 *
 * The `openapi-config` pseudo-subsystem has no runtime dir to delete (its
 * "install" is purely a YAML block injection); we refuse removal there and
 * point the user at the config file.
 *
 * The `auth-integrations` starter vendors into `<modules>/integrations/`
 * outside the subsystems root and is intentionally NOT auto-removable here —
 * removing it cleanly means also pulling the codegen-emitted `integration`
 * entity module, which is the entity layer's lifecycle, not ours.
 */
export class SubsystemRemoveCommand extends Command {
	static paths = [['subsystem', 'remove']];
	static usage = Command.Usage({
		description: 'Remove a vendored subsystem',
		examples: [
			['Remove the jobs subsystem', 'codegen subsystem remove jobs'],
			[
				'Skip the git-safety check (uncommitted edits will be lost)',
				'codegen subsystem remove jobs --force',
			],
			['Non-interactive parity with install', 'codegen subsystem remove jobs --yes'],
		],
	});

	name = Option.String({ required: true });
	// #7: parity with `subsystem install` so a non-interactive caller can pass
	// the same flag set across install/remove. Accepted but currently a no-op
	// (remove has no interactive prompt yet); kept for forward-compatibility.
	yes = Option.Boolean('--yes,-y', false);
	force = Option.Boolean('--force', false);
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});

		const desc = describeSubsystem(this.name);
		if (!desc) {
			printError(
				`Unknown subsystem '${this.name}'. Known: ${SUBSYSTEMS.map((s) => s.name).join(', ')}`,
			);
			return 2;
		}

		// Pseudo-subsystems with no vendored runtime dir aren't removable by
		// this command. Surface the right next-step instead of a silent no-op.
		if (desc.name === 'openapi-config') {
			printError(
				"openapi-config has no vendored runtime to remove — it's a config-only pseudo-subsystem.",
			);
			printInfo(
				'To uninstall: delete the `openapi:` block from codegen.config.yaml and uninstall the @nestjs/swagger peer dep.',
			);
			return 1;
		}
		if (desc.name === 'auth-integrations') {
			printError(
				'auth-integrations is vendored under <modules>/integrations/ alongside the codegen-emitted entity layer — not auto-removable here.',
			);
			printInfo(
				'To uninstall: remove the integrations/ directory and the ConnectionsAuthModule registration from app.module.ts by hand.',
			);
			return 1;
		}

		// Use the module-file-keyed detection from #4/#2 — we only remove
		// fully-installed subsystems. (An `incomplete` stub dir, e.g. the
		// bridge/ shells an events install drops, is the events install's to
		// clean up — removing the dir directly would break the events drizzle
		// backend's imports.)
		const installed = await detectInstalledSubsystems(ctx);
		const target = installed.find((i) => i.name === desc.name);
		if (!target) {
			if (isJsonMode()) {
				printJson({
					command: 'subsystem remove',
					subsystem: desc.name,
					status: 'not-installed',
				});
			} else {
				printError(`${desc.name} is not installed — nothing to remove.`);
			}
			return 1;
		}

		// The schema barrel would name a file that imports a deleted one, and drizzle-kit loads nothing (#348).
		const dependents = referencedBy(desc.name, installed.map((i) => i.name));
		if (dependents.length > 0) {
			printError(
				`${desc.name} can't be removed yet: the tables of ${dependents.join(' and ')} reference its own. ` +
					`Run ${dependents.map((d) => `\`codegen subsystem remove ${d}\``).join(' and ')} first.`,
			);
			return 1;
		}

		const subsystemDir = target.path;
		if (!fs.existsSync(subsystemDir)) {
			// Detection said yes, fs says no — inconsistency. Bail.
			printError(
				`Detected install at ${subsystemDir} but the directory is gone — refusing to act.`,
			);
			return 1;
		}

		// Git safety — mirrors `SubsystemInstallCommand`. Uncommitted edits
		// inside the subsystem dir would be silently destroyed otherwise.
		if (!this.force) {
			const rel = path.relative(ctx.cwd, subsystemDir) || subsystemDir;
			const gitCheck = checkGitSafety([rel], ctx.cwd);
			if (gitCheck.problem) {
				printError(gitCheck.problem);
				return 1;
			}
			if (gitCheck.inRepo && !gitCheck.clean) {
				printError(`Uncommitted changes under ${subsystemDir}. Pass --force to delete anyway.`);
				return 1;
			}
		}

		// Delete the vendored directory.
		try {
			removeRecorded(subsystemDir, { recursive: true, force: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			printError(`Failed to remove ${subsystemDir}: ${message}`);
			return 1;
		}

		// Regenerate the barrels — detection now no longer finds this subsystem,
		// so neither `SUBSYSTEM_MODULES` nor the schema references it. The app imports
		// them: a failed regeneration fails the removal, naming the file (JOBS-0, #655).
		try {
			const generatedDir = projectLayout(ctx.cwd, ctx.config).generated;
			await regenerateSubsystemBarrel({ ctx, generatedDir });
			regenerateSubsystemSchemaBarrel({ ctx, generatedDir });
			await refreshDatabaseFiles(ctx);
		} catch (err: unknown) {
			return reportRegenerationFailure('subsystem remove', err);
		}

		if (isJsonMode()) {
			printJson({
				command: 'subsystem remove',
				subsystem: desc.name,
				status: 'removed',
				path: subsystemDir,
			});
			return 0;
		}

		printSuccess(
			`${desc.name} subsystem removed (${path.relative(ctx.cwd, subsystemDir) || subsystemDir}).`,
		);
		printInfo('Regenerated <generated>/subsystems.ts and subsystems-schema.ts.');
		printInfo('Next steps (manual):');
		const hand = HAND_REGISTERED[desc.name];
		const steps = [
			...(hand ? [`Remove the \`${hand.module}\` registration from app.module.ts.`] : []),
			...(composesSubsystem(desc.name)
				? [`Nothing to remove from app.module.ts — SUBSYSTEM_MODULES no longer composes ${desc.name}.`]
				: []),
			...(SUBSYSTEM_TABLES[desc.name] ? ['Run your migration: its tables are no longer in the schema.'] : []),
			`Remove the \`${desc.name}:\` block from codegen.config.yaml (if you no longer want it).`,
		];
		steps.forEach((step, i) => printInfo(`  ${i + 1}. ${step}`));
		return 0;
	}
}

// ---------------------------------------------------------------------------
// NounModule default export
// ---------------------------------------------------------------------------

const subsystemNoun: NounModule = {
	name: 'subsystem',
	commandClasses: [
		SubsystemInstallCommand,
		SubsystemListCommand,
		SubsystemRemoveCommand,
	] as CommandClass[],
	summary,
	hints,
};

export default subsystemNoun;
