/**
 * Entity noun — codegen entity / entity new / entity list / entity validate
 *
 * Implements SPEC-CLI-02. Delegates actual generation to the shared Hygen
 * helper so behavior matches the legacy src/cli.ts.
 */

import { configOrDefaults } from '../../config/project-config.js';
import { targetPairRow } from '../../targets/pairs.js';
import fs from 'node:fs';
import path from 'node:path';
import { Command, Option } from 'clipanion';
import type { CommandClass } from 'clipanion';

import { loadEntityFromYaml, loadEntitiesFromYaml } from '../../utils/yaml-loader.js';
import { analyzeDomain } from '../../index.js';
import { relationshipsDirFor } from '../../config/junctions-dir.js';
import { preflightEntityTargets, renderEntityTargets } from '../shared/entity-render.js';
import { scopedClientPreflight } from '../shared/database-file.js';
import { otherWiringScaffolds, removeOtherWiringFiles } from '../../emitters/composition/stale-files.js';
import { isPatternStackWiring } from '../../targets/apps.js';
import { listEntityYamls } from '../../utils/find-yaml-files.js';
import { invalidDefinitionError } from '../../utils/definition-invariant.js';
import {
	loadAppPatternsForCli,
	patternLoadIssues,
	resolvePatternGlobs,
} from '../shared/pattern-globs.js';

import { loadContext, type Context } from '../shared/context.js';
import { checkGitSafety } from '../shared/git-safety.js';
import {
	regenerateBarrels,
} from '../shared/barrel-generator.js';
import { regenerateSubsystemBarrel } from '../shared/subsystem-barrel-generator.js';
import { regenerateSubsystemSchemaBarrel } from '../shared/subsystem-schema-generator.js';
import { generateBridgeRegistry } from '../shared/bridge-registry-generator.js';
import { generateOrchestrationModules } from '../shared/orchestration-generator.js';
import {
	_resetRegistryForTests,
	getAllOrchestrationPatterns,
	loadAppPatterns,
} from '../../patterns/registry.js';
import { generateEventCodegen } from '../shared/event-codegen-generator.js';
import { emitProviderModules } from '../shared/provider-module-generator.js';
import {
	isSemanticEnabled,
	regenerateSemanticModel,
} from '../shared/semantic-generator.js';
import { regenerateRelationsManifest } from '../shared/relations-generator.js';
import { runAccessPostStep } from '../shared/project-access.js';
import { runSyncPostStep } from '../shared/project-sync.js';
import { validateSemanticModel } from '../../parser/validate-semantic.js';
import { emitAdapters } from '../shared/adapter-emission-generator.js';
import { resolveRuntimeMode } from '../shared/runtime-import.js';
import {
	loadFrontendEmitContext,
	emitFrontendSetWithGraph,
	type ClientGraph,
	CrossSyncModeHopError,
	ReservedRelationAliasError,
} from '../../emitters/frontend/index.js';
import { configuredSubsystemNames } from '../shared/subsystem-detect.js';
import { projectLayout } from '../shared/project-layout.js';
import { TablesConfigSchema, TenancyConfigSchema } from '../../schema/codegen-config.schema.js';
import { emitsFrontend, projectSyncMode } from '../../derived/sync/index.js';
import {
	buildJobBridgeTriggers,
	buildJobScheduledEvents,
} from '../shared/job-emission-generator.js';
import { emitJobHandlers } from '../shared/emit-jobs.js';
import {
	printRejections,
	rejectionEntry,
	reportPreflightStop,
	type RejectionEntry,
} from '../shared/run-rejections.js';

import { theme } from '../ui/theme.js';
import { icons } from '../ui/icons.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';
import { reportRegenerationFailure } from '../shared/generated-file.js';
import { generating } from '../../utils/generated-file.js';
import type { PaneOutput } from '../ui/pane.js';
import type { Hint } from '../ui/hints.js';
import type { NounModule } from '../noun-module.js';
import {
	bridgeInstalled,
	bridgeRegistryFile,
	eventsInstalled,
	integrationInstalled,
	jobsInstalled,
	planPatternStackComposition,
	writePatternStackIntegrations,
	printPatternStackComposition,
	writePatternStackComposition,
} from '../shared/pattern-stack-composition.js';
import { eventsGeneratedDir } from '../shared/pattern-stack-subsystems.js';
import { integrationsRoot } from '../../config/integration-layout.js';
import { envExamplePath } from '../shared/project-settings.js';
import { APP_CONFIG_FILE, writeAppConfig } from '../shared/app-config-generator.js';
import { bridgePrerequisite } from '../shared/pattern-stack-subsystems.js';
import { patternStackRelationshipYamlsRefusal } from '../shared/storage-only.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------


interface EntitySummaryRow {
	name: string;
	pattern: string;
	fields: number;
	queries: number;
	file: string;
}

/**
 * Render an entity's pattern choice as a single display string for the
 * summary/list tables. `pattern:` wins; `patterns:` joins with `+`; the
 * library `Base` pattern is the fallback for entities that declare
 * neither. Matches the user-facing labels the registry uses.
 */
function summarizePatternLabel(entity: {
	pattern?: string;
	patterns?: string[];
}): string {
	if (typeof entity.pattern === 'string' && entity.pattern.length > 0) {
		return entity.pattern;
	}
	if (Array.isArray(entity.patterns) && entity.patterns.length > 0) {
		return entity.patterns.join('+');
	}
	return 'Base';
}

function summarizeEntityFile(filePath: string): EntitySummaryRow | null {
	const result = loadEntityFromYaml(filePath);
	if (!result.success) return null;
	const def = result.definition;
	return {
		name: def.entity.name,
		pattern: summarizePatternLabel(def.entity as {
			pattern?: string;
			patterns?: string[];
		}),
		fields: Object.keys(def.fields ?? {}).length,
		queries: Array.isArray(
			(def as unknown as { queries?: unknown[] }).queries
		)
			? ((def as unknown as { queries: unknown[] }).queries).length
			: 0,
		file: filePath,
	};
}

function padRight(s: string, n: number): string {
	return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

// ---------------------------------------------------------------------------
// summary + hints
// ---------------------------------------------------------------------------

async function summary(ctx: Context): Promise<PaneOutput> {
	const layout = projectLayout(ctx.cwd, ctx.config);
	if (ctx.entityCount === 0) {
		return {
			title: 'entities',
			body: [
				'No entities defined yet.',
				'',
				`Create one at ${theme.system(`${path.relative(ctx.cwd, layout.entities) || '.'}/<name>.yaml`)} to get started.`,
			],
		};
	}

	const files = listEntityYamls(layout.entities, layout.nonEntityDirs);
	const rows = files.map(summarizeEntityFile).filter((r): r is EntitySummaryRow => r !== null);

	const patterns = new Set(rows.map((r) => r.pattern));
	const queryCount = rows.reduce((sum, r) => sum + r.queries, 0);

	const nameCol = Math.max(4, ...rows.map((r) => r.name.length));
	const patCol = Math.max(7, ...rows.map((r) => r.pattern.length));

	const body = rows.map((r) => {
		const fields = `${r.fields} fields`.padEnd(10);
		const queries = `${r.queries} queries`.padEnd(10);
		return `${theme.system(icons.bullet)} ${padRight(r.name, nameCol)}  ${theme.muted(
			padRight(r.pattern, patCol)
		)}  ${theme.muted(fields)} ${theme.muted(queries)}`;
	});

	return {
		title: 'entities',
		body,
		footer: `${rows.length} entities · ${patterns.size} patterns · ${queryCount} queries`,
	};
}

async function hints(ctx: Context): Promise<Hint[]> {
	if (!ctx.isInitialized) {
		return [{ command: 'codegen init', description: 'Initialize project' }];
	}
	if (ctx.entityCount === 0) {
		return [
			{
				command: `codegen entity new ${path.relative(ctx.cwd, path.join(projectLayout(ctx.cwd, ctx.config).entities, '<name>.yaml'))}`,
				description: 'Generate first entity',
			},
		];
	}
	const baseHints: Hint[] = [
		{ command: 'codegen entity new <file>', description: 'Generate one entity' },
		{ command: 'codegen entity new --all', description: 'Regenerate all entities' },
		{ command: 'codegen entity validate', description: 'Validate YAML definitions' },
		{ command: 'codegen entity list', description: 'List entities as a table' },
	];

	// Track D (RFC-0001): provider/adapter codegen has no command of its own —
	// it is a post-step of `entity new`. Surface that here when the project has
	// provider definitions, so the only discoverability path doesn't depend on
	// reading `entity new --help`.
	const providersDir = projectLayout(ctx.cwd, ctx.config).providers;
	if (fs.existsSync(providersDir)) {
		baseHints.push({
			command: 'codegen entity new --all',
			description: 'Regenerate provider modules + adapter scaffolds (Track D)',
		});
	}

	return baseHints;
}

// ---------------------------------------------------------------------------
// EntityNewCommand
// ---------------------------------------------------------------------------

/**
 * An `entity new` stop before any target is considered — a usage error, no
 * entity YAML, a dirty generated-output tree. Text mode prints it; JSON mode
 * gets `{ command, status: 'error', error }`, never an empty stdout (#669).
 */
function reportEntityNewError(error: string, code: 1 | 2): 1 | 2 {
	if (isJsonMode()) {
		printJson({ command: 'entity new', status: 'error', error });
	} else {
		printError(error);
	}
	return code;
}

export class EntityNewCommand extends Command {
	static paths = [['entity', 'new']];
	static usage = Command.Usage({
		description: 'Generate code for one or more entities from YAML',
		details: `
			Generates the backend backend module (entity, repository, service, controller, module, DTOs, use-cases) for the named entity (or all entities with \`--all\`), then runs the post-generation codegen steps that share this entrypoint:

			- **Event codegen** — \`AppDomainEvent\` union + typed bus from \`events/*.yaml\`.
			- **Bridge registry** — when the bridge subsystem is installed.
			- **Orchestration modules** — from orchestration patterns.
			- **Provider + adapter codegen (Track D, RFC-0001)** — when \`definitions/providers/*.yaml\` exist, emits one provider module per file into \`<backendSrc>/integrations/providers/\` and the matching adapter scaffolds + \`@generated\` files into \`<backendSrc>/integrations/\`. Author-owned scaffolds are emit-once (never overwritten); \`@generated\` files re-emit each run. With no providers dir the step is silently skipped.

			There is no separate \`provider\`, \`integration\`, or \`gen\` command — Track D codegen is driven entirely by re-running \`entity new\`. The \`just gen\` / \`just gen-all\` recipes are thin wrappers over it.
		`,
		examples: [
			['Generate a single entity', 'codegen entity new entities/contact.yaml'],
			['Regenerate all entities', 'codegen entity new --all'],
			[
				'Regenerate everything incl. provider/adapter codegen',
				'codegen entity new --all',
			],
			['Preview without writing', 'codegen entity new entities/contact.yaml --dry-run'],
		],
	});

	yaml = Option.String({ required: false });
	all = Option.Boolean('--all', false);
	dryRun = Option.Boolean('--dry-run', false);
	force = Option.Boolean('--force', false);
	only = Option.String('--only', { required: false });
	continueOnError = Option.Boolean('--continue-on-error', true);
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

		if (this.all && this.yaml) {
			return reportEntityNewError('Pass either a YAML path or --all, not both.', 2);
		}

		let targets: string[] = [];
		if (this.all) {
			const dir = projectLayout(ctx.cwd, ctx.config).entities;
			targets = listEntityYamls(dir, projectLayout(ctx.cwd, ctx.config).nonEntityDirs);
			if (targets.length === 0) {
				return reportEntityNewError(`No entity YAML files found in ${dir}`, 1);
			}
		} else if (this.yaml) {
			targets = [path.resolve(ctx.cwd, this.yaml)];
		} else {
			return reportEntityNewError('Missing YAML path. Pass a file or --all.', 2);
		}

		// Pre-flight — the per-target half shared with `junction new` (JUNC-0).
		const {
			validated,
			invalid,
			runRejections,
			emitsErrors,
			emitsWarnings,
			jobLoad,
			providerSet,
			tsAliases,
		} = await preflightEntityTargets(ctx, targets);
		const { jobsDir, providers: providersDir } = projectLayout(ctx.cwd, ctx.config);

		printRejections([...invalid, ...runRejections]);

		if (runRejections.length > 0 || (invalid.length > 0 && !this.continueOnError)) {
			return reportPreflightStop('entity new', [...invalid, ...runRejections]);
		}

		// SCOPE-1: the app's own database file must wrap its client with `scopedClient`, before anything is written.
		const clientCheck = scopedClientPreflight('entity new', ctx);
		if (clientCheck === null) return 1;

		// Git safety — we don't know specific output paths without running Hygen,
		// so scope the check to the cwd's generated source roots if we can.
		if (!this.force) {
			const outputRoots = projectLayout(ctx.cwd, ctx.config);
			const gitCheck = checkGitSafety([outputRoots.backendSrc, outputRoots.modules, outputRoots.generated], ctx.cwd);
			if (gitCheck.inRepo && !gitCheck.clean) {
				const error = `Uncommitted changes in ${gitCheck.dirty.length} generated-output files. Pass --force to overwrite.`;
				// JSON mode stops too (it used to fall through and overwrite them): CLI-1.
				if (isJsonMode()) return reportEntityNewError(error, 1);
				printWarning(error);
				return 1;
			}
		}

		// Compute barrel plan (used in both dry-run reporting and post-gen execution).
		const entitiesDir = projectLayout(ctx.cwd, ctx.config).entities;
		const nonEntityDirs = projectLayout(ctx.cwd, ctx.config).nonEntityDirs;
		const relationshipsDir = relationshipsDirFor(ctx.cwd);
		const generatedDir = projectLayout(ctx.cwd, ctx.config).generated;

		const subsystemsRoot = projectLayout(ctx.cwd, ctx.config).subsystems;
		// Runtime mode (ADR-037) drives WHERE consumer-specific generated code
		// lands. Vendored mode keeps the legacy `<subsystemsRoot>/<name>/generated`
		// tree (next to the runtime it imports). Package mode has no vendored tree,
		// so the generated event files + scope union + bridge registry land beside
		// the other `src/generated/*` barrels, with runtime imports routed through
		// the published `@pattern-stack/codegen` subpaths.
		const runtimeMode = resolveRuntimeMode(ctx.config);

		const eventsDir = projectLayout(ctx.cwd, ctx.config).eventsDir;
		// Event codegen output. Package mode → `src/generated/events/` (the 5 files
		// import the events runtime via the package subpath); also the dir the
		// bridge registry validates trigger events against (so package-mode trigger
		// validation now works).
		const eventCodegenOutputDir = eventsGeneratedDir(ctx, generatedDir);
		// Bridge registry output is mode-aware (ADR-037). Vendored mode writes
		// `registry.ts` into the vendored `bridge/generated/` tree (next to the
		// runtime it types against). Package mode lands `bridge-registry.ts` beside
		// the other `src/generated/*` barrels, threaded into `BridgeModule.forRoot`
		// by the subsystem barrel.
		const bridgeInstalledForRegistry = configuredSubsystemNames(
			ctx.config as Record<string, unknown> | null | undefined,
		).includes('bridge');
		const bridgeRegistryOutputDir =
			runtimeMode === 'package'
				? generatedDir
				: path.resolve(subsystemsRoot, 'bridge/generated');
		// Handlers dir: `<backend_src>/jobs` (the layout's `jobHandlers`).
		// Recursive scan tolerates absent dir (returns empty registry).
		const layout = projectLayout(ctx.cwd, ctx.config);

		// `runtimeMode` (ADR-037) is resolved above — it drives the bridge
		// registry output (mode-aware) plus every runtime import specifier the
		// integration emitters write. Defaults to `package` (the new default).
		const bridgeHandlersDir = layout.jobHandlers;

		// Orchestration emission root (ADR-032 Phase 3-2 / O-6):
		// `paths.orchestration_src`, default `<backend_src>/orchestration`.
		const orchestrationOutputRoot = layout.orchestration;

		// Pattern globs used to discover orchestration patterns — the resolved
		// `patterns:` list (default `<backend_src>/patterns/*.pattern.ts`).
		const orchestrationGlobs = resolvePatternGlobs(ctx);

		// Helper — reload registry + return orchestration patterns. A throw
		// fails the orchestration step (JOBS-1, #660); a per-file loader error
		// already stopped the run in the pre-flight (JOBS-2).
		// The event codegen (EVT-3, S-1): one set of options for the Nest run, the pattern-stack run and both dry runs.
		const runEventCodegen = (opts: { wiring?: 'pattern-stack'; dryRun?: boolean } = {}) =>
			generateEventCodegen({
				entitiesDir,
				nonEntityDirs,
				eventsDir,
				outputDir: eventCodegenOutputDir,
				mode: runtimeMode,
				extraSugarEvents: jobScheduledEvents,
				...opts,
			});
		// Written: an error-severity issue means nothing was written (the modules the app imports would stay stale), so
		// it fails the command, naming the output folder (JOBS-1).
		const writeEventCodegen = (wiring?: 'pattern-stack') =>
			generating(eventCodegenOutputDir, async () => {
				const result = await runEventCodegen({ wiring });
				const errors = result.issues.filter((i) => i.severity === 'error');
				if (errors.length > 0) {
					throw new Error(errors.map((i) => `${i.message}${i.path ? ` (${i.path})` : ''}`).join('; '));
				}
				return result;
			});

		const loadOrchestrationPatterns = async () => {
			_resetRegistryForTests({ includeLibrary: false });
			await loadAppPatterns(orchestrationGlobs, ctx.cwd);
			return getAllOrchestrationPatterns();
		};

		// The pre-flight loaded the job definitions; because the bridge/schedule
		// contributions come from the LOADED defs (not the emitted files), there is
		// no two-pass ordering hazard.
		const jobScheduledEvents = jobLoad.jobs.flatMap((j) =>
			buildJobScheduledEvents(j),
		);
		const jobBridgeTriggers = jobLoad.jobs.flatMap((j) =>
			buildJobBridgeTriggers(j, path.join(jobsDir, `${j.type}.yaml`)),
		);

		// TGT-2b: a storage-only target (`layers: 'storage'` on its TARGET_PAIRS row — SQLite) writes the table modules,
		// their .sql and the schema barrel, nothing else; the dry run predicts exactly that.
		const target = configOrDefaults(ctx.config).target;
		const storageOnly = targetPairRow(target).layers === 'storage';
		// PW-3: pattern-stack wiring has no Nest modules barrel and no Nest post-steps; its composition replaces them.
		const patternStackWiring = isPatternStackWiring(target);
		const storageOnlyNote =
			`target ${target.database}: storage layer only — the schema barrel; skipped the modules barrel, relations ` +
			'manifest, subsystem barrels, event / bridge / jobs codegen, orchestration, frontend and integrations ' +
			'(they come with wiring: pattern-stack, G7).';

		// PW-3a: pattern-stack wiring has no relationship pipeline yet (junctions came with PW-3c); a project that has
		// relationship YAMLs is refused by name rather than generated with those tables silently missing from the schema
		// barrel.
		const relationshipRefusal = patternStackRelationshipYamlsRefusal(ctx, 'entity new');
		if (relationshipRefusal) {
			printError(relationshipRefusal);
			return 1;
		}

		// PW-3a: the dry run predicts a pattern-stack run too — the schema barrel without the Nest modules barrel, and the
		// composition's files (or its refusal, e.g. a cycle between contexts).
		// J-1: the bridge combines events (on a bus that drains an outbox) and jobs: with either gone its triggers would never
		// start a run, so the command stops, naming what is missing. A dry run stops the same way (review #985).
		if (patternStackWiring) {
			const bridgeProblem = bridgeInstalled(ctx) ? bridgePrerequisite(ctx) : null;
			if (bridgeProblem) {
				printError(`[codegen] wiring: pattern-stack: the bridge subsystem is installed, but ${bridgeProblem}`);
				return 1;
			}
		}
		if (this.dryRun && patternStackWiring) {
			const barrelPlan = await regenerateBarrels({
				ctx, entitiesDir, nonEntityDirs, relationshipsDir, generatedDir, dryRun: true, modulesBarrel: false, junctions: true,
			});
			let compositionFiles: string[];
			// S-1: with events installed, the real run also writes the event set and the subsystem schema barrel.
			let eventFiles: string[] = [];
			// S-3: the integration files (systems, factories, adapters, sinks) the real run writes.
			let integrationFiles: string[] = [];
			// J-1: the YAML jobs' files and the bridge registry; the job registry
			// (`jobs.ts`) is the composition's, listed with it.
			let jobFiles: string[] = [];
			try {
				compositionFiles = planPatternStackComposition(ctx).map((f) => f.path);
				// SET-1: and `.env.example`, from the same settings as `<generated>/settings.ts`.
				compositionFiles.push(envExamplePath(ctx));
				// CFG-1: `app-config.ts`, refreshed on every run.
				compositionFiles.push(path.resolve(generatedDir, APP_CONFIG_FILE));
				const plannedIntegrations = writePatternStackIntegrations(ctx, { entitiesDir, generatedDir, dryRun: true });
				integrationFiles = plannedIntegrations ? [...plannedIntegrations.written, ...plannedIntegrations.scaffoldsWritten] : [];
				if (jobsInstalled(ctx)) {
					const plannedJobs =
						jobLoad.jobs.length > 0
							? emitJobHandlers({ jobs: jobLoad.jobs, jobsHandlersDir: bridgeHandlersDir, mode: runtimeMode, wiring: 'pattern-stack', dryRun: true })
							: { basesWritten: [], scaffoldsWritten: [] };
					jobFiles = [
						...plannedJobs.basesWritten,
						...plannedJobs.scaffoldsWritten,
						...(bridgeInstalled(ctx) ? [bridgeRegistryFile(ctx, generatedDir)] : []),
					];
				}
				if (eventsInstalled(ctx)) {
					const plannedEvents = await runEventCodegen({ wiring: 'pattern-stack', dryRun: true });
					eventFiles = [
						...plannedEvents.files.map((f) => f.outputPath),
						path.resolve(generatedDir, 'subsystems-schema.ts'),
					];
				}
			} catch (err: unknown) {
				// JSON mode gets the reason too, never an empty stdout.
				return reportRegenerationFailure('entity new', err);
			}
			// ACCESS-1: `permissions.ts` and `ACCESS.md`, or the refusal the real run would stop on.
			const accessPlan = await runAccessPostStep({ ctx, entitiesDir, generatedDir, dryRun: true });
			// SYNC-1: `sync/electric.sql`, written or removed.
			const syncPlan = await runSyncPostStep({ ctx, entitiesDir, generatedDir, dryRun: true });
			if (isJsonMode()) {
				printJson({
					command: 'entity new',
					dryRun: true,
					wiring: 'pattern-stack',
					...clientCheck,
					barrels: { modules: null, schema: barrelPlan.schemaBarrel, entityCount: barrelPlan.entityCount },
					composition: compositionFiles,
					events: eventFiles,
					integrations: integrationFiles,
					jobs: jobFiles,
					access: accessPlan.report,
					sync: syncPlan.report,
				});
			} else {
				for (const f of compositionFiles) printInfo(`[dry run] composition: ${path.relative(ctx.cwd, f)}`);
				for (const f of eventFiles) printInfo(`[dry run] events: ${path.relative(ctx.cwd, f)}`);
				for (const f of integrationFiles) printInfo(`[dry run] integrations: ${path.relative(ctx.cwd, f)}`);
				for (const f of jobFiles) printInfo(`[dry run] jobs: ${path.relative(ctx.cwd, f)}`);
			}
			return invalid.length === 0 && accessPlan.ok && syncPlan.ok ? 0 : 1;
		}

		if (this.dryRun && storageOnly) {
			const barrelPlan = await regenerateBarrels({
				ctx,
				entitiesDir,
				nonEntityDirs,
				relationshipsDir,
				generatedDir,
				dryRun: true,
				modulesBarrel: false,
			});
			const syncPlan = await runSyncPostStep({ ctx, entitiesDir, generatedDir, dryRun: true });
			if (isJsonMode()) {
				printJson({
					command: 'entity new',
					dryRun: true,
					storageOnly: true,
					barrels: { modules: null, schema: barrelPlan.schemaBarrel, entityCount: barrelPlan.entityCount },
					sync: syncPlan.report,
				});
			} else {
				printInfo(`[dry run] ${storageOnlyNote}`);
			}
			return invalid.length === 0 && syncPlan.ok ? 0 : 1;
		}

		if (this.dryRun) {
			const barrelPlan = await regenerateBarrels({
				ctx,
				entitiesDir,
				nonEntityDirs,
				relationshipsDir,
				generatedDir,
				dryRun: true,
			});

			const semanticPlan = isSemanticEnabled(ctx)
				? regenerateSemanticModel({ ctx, entitiesDir, generatedDir, dryRun: true })
				: null;
			// Same failure contract as the real run below: a relation-key
			// collision is reported as an error and fails the command — never an
			// uncaught stack trace (docs/specs/REL-1.md §3).
			let relationsPlan: Awaited<ReturnType<typeof regenerateRelationsManifest>> | null = null;
			let relationsError: string | null = null;
			try {
				relationsPlan = await regenerateRelationsManifest({
					ctx,
					entitiesDir,
					generatedDir,
					dryRun: true,
				});
			} catch (err: unknown) {
				relationsError = err instanceof Error ? err.message : String(err);
			}

			// ACCESS-1: the same failure contract: a grant that names nothing fails the dry run as it fails the real one.
			const accessPlan = await runAccessPostStep({ ctx, entitiesDir, generatedDir, dryRun: true });
			// SYNC-1: `sync/electric.sql`, written or removed.
			const syncPlan = await runSyncPostStep({ ctx, entitiesDir, generatedDir, dryRun: true });

			const eventCodegenPlan = await runEventCodegen({ dryRun: true });

			const bridgeRegistryPlan = await generateBridgeRegistry({
				handlersDir: bridgeHandlersDir,
				eventsGeneratedDir: eventCodegenOutputDir,
				outputDir: bridgeRegistryOutputDir,
				mode: runtimeMode,
				bridgeInstalled: bridgeInstalledForRegistry,
				extraTriggers: jobBridgeTriggers,
				dryRun: true,
			});

			// Orchestration emission plan (ADR-032 Phase 3-2/3). Best-effort —
			// emission errors warn-but-don't-fail the dry-run report.
			const orchestrationPatterns = await loadOrchestrationPatterns();
			let orchestrationPlan: ReturnType<typeof generateOrchestrationModules> | null = null;
			try {
				orchestrationPlan = generateOrchestrationModules({
					patterns: orchestrationPatterns,
					outputRoot: orchestrationOutputRoot,
					dryRun: true,
				});
			} catch (err: unknown) {
				if (!isJsonMode()) {
					const msg = err instanceof Error ? err.message : String(err);
					printWarning(`orchestration codegen plan failed — ${msg}`);
				}
			}

			if (isJsonMode()) {
				printJson({
					command: 'entity new',
					dryRun: true,
					entities: validated.map((v) => ({ name: v.name, file: v.file })),
					...clientCheck,
					totals: { planned: validated.length, invalid: invalid.length },
					invalid: invalid.map(rejectionEntry),
					barrels: {
						modules: barrelPlan.modulesBarrel,
						schema: barrelPlan.schemaBarrel,
						entityCount: barrelPlan.entityCount,
						modulesContent: barrelPlan.modulesContent,
						schemaContent: barrelPlan.schemaContent,
					},
					relations: {
						file: relationsPlan?.file ?? null,
						apiIncludesFile: relationsPlan?.includesFile ?? null,
						warnings: relationsPlan?.warnings ?? [],
						error: relationsError,
					},
					access: accessPlan.report,
					sync: syncPlan.report,
					eventCodegen: {
						outputDir: eventCodegenPlan.outputDir,
						eventCount: eventCodegenPlan.eventCount,
						files: eventCodegenPlan.files.map((f) => ({
							name: f.name,
							outputPath: f.outputPath,
							content: f.content,
						})),
					},
					bridgeRegistry: {
						outputDir: bridgeRegistryPlan.outputDir,
						triggerCount: bridgeRegistryPlan.triggerCount,
						eventTypeCount: bridgeRegistryPlan.eventTypeCount,
						files: bridgeRegistryPlan.files.map((f) => ({
							name: f.name,
							outputPath: f.outputPath,
							content: f.content,
						})),
					},
					orchestration: orchestrationPlan
						? {
								outputRoot: orchestrationPlan.outputRoot,
								patterns: orchestrationPlan.patterns.map((p) => ({
									name: p.patternName,
									slug: p.slug,
									outputDir: p.outputDir,
								})),
								files: orchestrationPlan.files.map((f) => ({
									name: f.name,
									outputPath: f.outputPath,
									relativePath: f.relativePath,
								})),
							}
						: null,
					emits: {
						warnings: emitsWarnings.map((w) => ({
							entity: w.entity ?? null,
							type: w.type,
							message: w.message,
						})),
						errors: emitsErrors.map((e) => ({
							entity: e.entity ?? null,
							type: e.type,
							message: e.message,
						})),
					},
				});
			} else {
				printInfo(`Dry run — ${validated.length} entities would be generated:`);
				for (const v of validated) {
					console.log(`  ${theme.muted(icons.arrow)} ${v.name}  ${theme.muted(v.file)}`);
				}
				console.log('');
				printInfo(`Barrels (${barrelPlan.entityCount} entities):`);
				console.log(`  ${theme.muted(icons.arrow)} ${barrelPlan.modulesBarrel}`);
				console.log(`  ${theme.muted(icons.arrow)} ${barrelPlan.schemaBarrel}`);
				if (semanticPlan) {
					printInfo(
						semanticPlan.skip !== undefined
							? `semantic model: skipped — ${semanticPlan.skip}`
							: `semantic model (${Object.keys(semanticPlan.result.contents).length} files): ${semanticPlan.result.outDir}`,
					);
				}
				if (relationsPlan) {
					printInfo(`relations manifest: ${relationsPlan.file}`);
					printInfo(`api include allowlist: ${relationsPlan.includesFile}`);
					for (const warning of relationsPlan.warnings) {
						printWarning(`relations: ${warning}`);
					}
				} else {
					printError(`relations manifest generation failed — ${relationsError}`);
				}
				printInfo(
					`event codegen (${eventCodegenPlan.eventCount} events) → ${eventCodegenPlan.outputDir}`,
				);
			}
			// A dry run predicts the real run's exit code: a relation-key collision
			// (REL-1) and rejected entities (CLI-0) each fail it, the latter
			// whatever `--continue-on-error` says.
			if (relationsError !== null || !accessPlan.ok || !syncPlan.ok) return 1;
			return invalid.length > 0 ? 1 : 0;
		}

		// Invoke Hygen for each validated target.
		const rendered = renderEntityTargets(ctx, validated, {
			continueOnError: this.continueOnError,
		});
		const succeeded = rendered.succeeded;

		const failed: RejectionEntry[] = [...invalid.map(rejectionEntry), ...rendered.failed];

		// Regenerate the barrels once, after all Hygen invocations. Each is total:
		// - `<generated>/modules.ts` + `schema.ts` — every .yaml in entitiesDir is
		//   re-scanned, so deleting an entity YAML and re-running removes it (ADR-017);
		// - `<generated>/subsystems.ts` + `app-config.ts` — re-read from
		//   `subsystems.install` + the per-subsystem option blocks;
		// - `<generated>/subsystems-schema.ts` — each installed subsystem's Drizzle
		//   tables + pgEnums, so drizzle-kit emits their CREATE TABLE / CREATE TYPE
		//   without the consumer hand-re-exporting them (the "#9 footgun").
		// The app imports every one of them: a failed regeneration fails the
		// command, naming the file (JOBS-0, #655).
		let barrelResult: Awaited<ReturnType<typeof regenerateBarrels>>;
		try {
			barrelResult = await regenerateBarrels({
				ctx,
				entitiesDir,
				nonEntityDirs,
				relationshipsDir,
				generatedDir,
				modulesBarrel: !storageOnly && !patternStackWiring,
				junctions: !storageOnly,
			});
		} catch (err: unknown) {
			return reportRegenerationFailure('entity new', err);
		}

		// Sync (SYNC-1): `<generated>/sync/electric.sql`, everything Electric needs from the database, written when an
		// entity syncs and removed when none does. Under every target and wiring: it is read by a database, not by the app,
		// and a project that moves to a database Electric cannot follow loses the file an earlier run wrote.
		const syncStep = await runSyncPostStep({ ctx, entitiesDir, generatedDir });

		// TGT-2b: a storage-only target (`layers: 'storage'` on its TARGET_PAIRS row — SQLite) stops at the schema barrel.
		// Every post-step below writes Nest-shaped code (the relations manifest's scopes, subsystems, events, the bridge,
		// the jobs scope union, orchestration, the frontend, integrations) that the storage layer has no use for yet; they
		// come with `wiring: pattern-stack` (G7). Named, never silent.
		if (storageOnly) {
			if (!isJsonMode()) {
				console.log('');
				printInfo(`${storageOnlyNote} Wrote ${path.relative(ctx.cwd, barrelResult.schemaBarrel)}.`);
				const total = validated.length + invalid.length;
				if (failed.length === 0) printSuccess(`${total} entities · ${succeeded.length} succeeded`);
				else printWarning(`${total} entities · ${succeeded.length} succeeded · ${failed.length} failed`);
			} else {
				// The real run's shape, with the skipped steps absent and `storageOnly` saying why.
				printJson({
					command: 'entity new',
					storageOnly: true,
					totals: { succeeded: succeeded.length, failed: failed.length },
					succeeded,
					failed,
					barrels: { modules: null, schema: barrelResult.schemaBarrel, entityCount: barrelResult.entityCount },
					sync: syncStep.report,
				});
			}
			return failed.length === 0 && syncStep.ok ? 0 : 1;
		}

		// Relations manifest (REL-1, ADR-044) — one `defineRelations()` over the
		// generated schema barrel, from the full entity + junction set. Unlike the
		// sibling post-steps this one is NOT warn-but-don't-fail: the emitted
		// `database.module.ts` imports the manifest, so a project that continues
		// past a failure here does not compile. A relation-key collision is a
		// declaration the author has to fix (docs/specs/REL-1.md §3).
		let relationsResult: Awaited<ReturnType<typeof regenerateRelationsManifest>> | null = null;
		let relationsFailed = false;
		try {
			relationsResult = await regenerateRelationsManifest({ ctx, entitiesDir, generatedDir });
			if (!isJsonMode()) {
				for (const warning of relationsResult.warnings) {
					printWarning(`relations: ${warning}`);
				}
			}
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			relationsFailed = true;
			printError(`relations manifest generation failed — ${msg}`);
		}

		// Access (ACCESS-1, ADR-049 §4): `<generated>/permissions.ts` (the catalog as types, the resolved grants as data)
		// and `ACCESS.md`, whole-set like the manifest above and under either wiring. A grant that names something that
		// does not exist fails the command; a permission no role is granted is printed (nothing checks one yet).
		const accessStep = await runAccessPostStep({ ctx, entitiesDir, generatedDir });

		// PW-3: under `target.wiring: pattern-stack` the per-context composition (one `@pattern-stack/wiring` module per context)
		// replaces the Nest modules. The Nest post-steps below (subsystems, events, the bridge, jobs, orchestration, the
		// frontend, integrations) come with S-1..S-3 and H-1; they are skipped by name, never silently.
		if (patternStackWiring) {
			if (relationsFailed) return 1;
			// S-1: with the events subsystem installed, its generated files (the typed bus without Nest, the registry the
			// scheduler reads) and the `domain_events` table in the subsystem schema barrel; the composition then writes
			// the `events` system.
			const withEvents = eventsInstalled(ctx);
			// J-1: the jobs system and the bridge (the drain the events system passes to its bus).
			const withJobs = jobsInstalled(ctx);
			const withBridge = bridgeInstalled(ctx);
			// (The bridge's prerequisite was checked before the dry run, for both.)
			// S-3: the `integration_*` audit tables reach drizzle-kit through the same barrel; J-1: the job tables and
			// `bridge_delivery` too.
			if (withEvents || integrationInstalled(ctx) || withJobs || withBridge) {
				try {
					await regenerateSubsystemSchemaBarrel({ ctx, generatedDir });
				} catch (err: unknown) {
					return reportRegenerationFailure('entity new', err);
				}
			}
			if (withEvents) {
				try {
					await writeEventCodegen('pattern-stack');
				} catch (err: unknown) {
					return reportRegenerationFailure('entity new', err);
				}
			}
			// CFG-1: `app-config.ts`, the config values the app reads (the pools and knobs the jobs system reads, the
			// `openapi:` block `createApp` serves the document from), on every run, as the Nest path's subsystem barrel does.
			try {
				writeAppConfig(generatedDir, ctx.config);
			} catch (err: unknown) {
				return reportRegenerationFailure('entity new', err);
			}
			// J-1: the YAML jobs (`define<Type>Job` and the emit-once factory), before the composition below writes the job
			// registry from its scan, and the bridge registry the events system's drain reads (after the event codegen: it
			// checks each trigger's event against the registry).
			if (withJobs) {
				try {
					if (jobLoad.jobs.length > 0) {
						generating(bridgeHandlersDir, () =>
							emitJobHandlers({ jobs: jobLoad.jobs, jobsHandlersDir: bridgeHandlersDir, mode: runtimeMode, wiring: 'pattern-stack' }),
						);
					}
					// The job registry is the composition's (written below, from the same scan as the jobDeps module).
					if (withBridge) {
						const registry = bridgeRegistryFile(ctx, generatedDir);
						await generating(registry, () =>
							generateBridgeRegistry({
								handlersDir: bridgeHandlersDir,
								eventsGeneratedDir: eventCodegenOutputDir,
								outputDir: path.dirname(registry),
								mode: runtimeMode,
								bridgeInstalled: true,
								extraTriggers: jobBridgeTriggers,
								wiring: 'pattern-stack',
							}),
						);
					}
				} catch (err: unknown) {
					return reportRegenerationFailure('entity new', err);
				}
			}
			// S-3: the providers' and surfaces' systems, the adapters, the sinks; the composition then writes the
			// `integrations` module and lists the systems.
			let integrationsResult: ReturnType<typeof writePatternStackIntegrations> = null;
			try {
				integrationsResult = generating(integrationsRoot(layout), () =>
					writePatternStackIntegrations(ctx, { entitiesDir, generatedDir, aliases: tsAliases?.aliases ?? {} }),
				);
			} catch (err: unknown) {
				return reportRegenerationFailure('entity new', err);
			}
			let patternStackResult: ReturnType<typeof writePatternStackComposition>;
			try {
				patternStackResult = writePatternStackComposition(ctx);
			} catch (err: unknown) {
				return reportRegenerationFailure('entity new', err);
			}
			const composition = patternStackResult.files;
			const total = validated.length + invalid.length;
			if (!isJsonMode()) {
				console.log('');
				printPatternStackComposition(ctx, patternStackResult);
				if (withEvents) printInfo(`events: ${path.relative(ctx.cwd, eventCodegenOutputDir)} (the typed bus, the registry), the events system`);
				if (integrationsResult) {
					const { plan } = integrationsResult;
					printInfo(
						`integrations: ${plan.systems.length} system(s) (${plan.systems.map((s) => s.name).join(', ')}), ` +
							`${plan.runs.length} run(s) in the integrations module, ${integrationsResult.written.length} @generated + ` +
							`${integrationsResult.scaffoldsWritten.length} scaffold(s) → ${path.relative(ctx.cwd, plan.root)}`,
					);
					for (const f of integrationsResult.scaffoldsSkipped) printInfo(`skipped scaffold ${path.relative(ctx.cwd, f)} (author-owned)`);
					for (const s of plan.skippedSurfaces) printWarning(`integrations: ${s.reason} (provider ${s.provider})`);
					for (const s of plan.skippedAssemblies) printWarning(`integrations: ${s.reason}`);
				}
				for (const f of otherWiringScaffolds('pattern-stack', integrationsRoot(layout))) {
					printWarning(
						`integrations: ${path.relative(ctx.cwd, f)} is a Nest adapter scaffold (author-owned, so not rewritten): ` +
							`port it to a plain class, or delete it to have the pattern-stack one written`,
					);
				}
				printInfo(
					'wiring: pattern-stack — skipped the post-steps that write Nest code or need a Nest app: the subsystem ' +
						'barrel, the ScopeEntityType union, bridge, jobs, orchestration, the semantic model, frontend (S-2, H-1, J-1).',
				);
				if (failed.length === 0) printSuccess(`${total} entities · ${succeeded.length} succeeded`);
				else printWarning(`${total} entities · ${succeeded.length} succeeded · ${failed.length} failed`);
			} else {
				printJson({
					command: 'entity new',
					wiring: 'pattern-stack',
					...clientCheck,
					totals: { succeeded: succeeded.length, failed: failed.length },
					succeeded,
					failed,
					composition: composition.map((f) => f.path),
					integrations: integrationsResult
						? {
								systems: integrationsResult.plan.systems.map((s) => s.name),
								runs: integrationsResult.plan.runs.map((r) => `${r.surface}.${r.entity}.${r.provider}`),
								written: integrationsResult.written,
								scaffoldsWritten: integrationsResult.scaffoldsWritten,
								scaffoldsSkipped: integrationsResult.scaffoldsSkipped,
								skippedSurfaces: integrationsResult.plan.skippedSurfaces,
								skippedAssemblies: integrationsResult.plan.skippedAssemblies,
								otherWiringScaffolds: otherWiringScaffolds('pattern-stack', integrationsRoot(layout)),
							}
						: null,
					removed: patternStackResult.removed,
					behind: patternStackResult.behind,
					needs: patternStackResult.needs,
					undescribed: patternStackResult.undescribed,
					access: accessStep.report,
					sync: syncStep.report,
				});
			}
			return failed.length === 0 && accessStep.ok && syncStep.ok ? 0 : 1;
		}

		// PW-3a: the pattern-stack wiring files an earlier `wiring: pattern-stack` run left behind (they import @pattern-stack/wiring).
		for (const f of removeOtherWiringFiles({
			wiring: 'nest',
			modulesDir: projectLayout(ctx.cwd, ctx.config).modules,
			generatedDir,
			integrationsDir: integrationsRoot(layout),
		})) {
			if (!isJsonMode()) printInfo(`removed (wiring: pattern-stack output): ${path.relative(ctx.cwd, f)}`);
		}
		for (const f of otherWiringScaffolds('nest', integrationsRoot(layout))) {
			printWarning(
				`integrations: ${path.relative(ctx.cwd, f)} is a pattern-stack scaffold (author-owned, so not rewritten): ` +
					`port it to Nest, or delete it to have the Nest one written`,
			);
		}

		// Regenerate the subsystem composition barrel (<generated>/subsystems.ts).
		// Total — re-reads `subsystems.install` + per-subsystem option blocks from
		// codegen.config.yaml every time. The app imports it, so a failed
		// regeneration fails the command naming the file (JOBS-0, #655) — the
		// warn-but-don't-fail this block used to do was the defect.
		let barrel: Awaited<ReturnType<typeof regenerateSubsystemBarrel>>;
		try {
			barrel = await regenerateSubsystemBarrel({ ctx, generatedDir });
			await regenerateSubsystemSchemaBarrel({ ctx, generatedDir });
		} catch (err: unknown) {
			return reportRegenerationFailure('entity new', err);
		}

		// Every post-step below writes files the app imports — the event codegen modules, the bridge registry, the orchestration
		// modules, the frontend tree, the provider / adapter / assembly / job
		// handler files. A failed step fails the command, naming the file (or the
		// step's output root when it failed before writing): JOBS-1, #660. Declared
		// skips (bridge not installed, no entities for the frontend, a surface with
		// no package) are not failures and stay informational.

		// Regenerate event codegen artifacts (EVT-3) after the barrels. An
		// error-severity issue means nothing was written — the modules the app
		// imports would stay stale — so it fails the command too.
		let eventCodegenResult: Awaited<ReturnType<typeof generateEventCodegen>>;
		try {
			eventCodegenResult = await writeEventCodegen();
		} catch (err: unknown) {
			return reportRegenerationFailure('entity new', err);
		}

		// Bridge registry codegen (BRIDGE-6, ADR-023 Phase 2). Runs AFTER event
		// codegen so the freshly-emitted eventRegistry is available for
		// build-time validation (an unknown / duplicate / audit-tier trigger fails).
		let bridgeRegistryResult: Awaited<ReturnType<typeof generateBridgeRegistry>>;
		try {
			bridgeRegistryResult = await generating(bridgeRegistryOutputDir, () =>
				generateBridgeRegistry({
					handlersDir: bridgeHandlersDir,
					eventsGeneratedDir: eventCodegenOutputDir,
					outputDir: bridgeRegistryOutputDir,
					mode: runtimeMode,
					bridgeInstalled: bridgeInstalledForRegistry,
					extraTriggers: jobBridgeTriggers,
				}),
			);
		} catch (err: unknown) {
			return reportRegenerationFailure('entity new', err);
		}
		if (bridgeRegistryResult.skipped && !isJsonMode()) {
			printInfo('bridge subsystem not installed — skipping bridge registry codegen');
		}

		// Orchestration emission (ADR-032 Phase 3-2/3). Hooked here so
		// `just gen-all` keeps being a single "build everything" entrypoint per
		// Phase 3-2 §3.2.
		let orchestrationResult: ReturnType<typeof generateOrchestrationModules>;
		try {
			orchestrationResult = await generating(orchestrationOutputRoot, async () =>
				generateOrchestrationModules({
					patterns: await loadOrchestrationPatterns(),
					outputRoot: orchestrationOutputRoot,
				}),
			);
		} catch (err: unknown) {
			return reportRegenerationFailure('entity new', err);
		}

		// Frontend emission (ADR-038 FE-4). Whole-set: renders the complete
		// frontend tree (base files, REST api client, collections, entity hooks,
		// store, fields, barrel) from the FULL entity set in one pass — so it runs
		// ONCE here, after the per-entity Hygen loop, never per entity. Gated on
		// `generate.frontend === true`; off by default (backend-only projects emit
		// nothing). A skip (no entities) prints; a failure fails the command. The
		// output is deterministic for a given entity set (safe under re-run /
		// baseline wipe-and-regenerate).
		let frontendResult: {
			written: string[];
			outDir: string;
			graph: ClientGraph | null;
		} | null = null;
		let frontendFailed = false;
		const frontendConfig = emitsFrontend(ctx.config) ? ctx.config : null;
		if (frontendConfig) {
			const frontendRoot = layout.frontendSrc;
			try {
				frontendResult = generating(frontendRoot, () => {
					const loaded = loadFrontendEmitContext(ctx.cwd, frontendConfig, { entitiesDir });
					if (loaded.skip !== undefined) {
						if (!isJsonMode()) printInfo(`frontend emission skipped — ${loaded.skip}`);
						return null;
					}
					const { ctx: frontendCtx, outDir: frontendOutDir } = loaded;
					const { written, graph } = emitFrontendSetWithGraph(
						frontendCtx,
						frontendOutDir,
					);
					return { written, outDir: frontendOutDir, graph };
				});
			} catch (err: unknown) {
				return reportRegenerationFailure('entity new', err);
			}
			if (frontendResult && !isJsonMode()) {
				printInfo(
					`frontend emitted (${frontendResult.written.length} files) → ${path.relative(ctx.cwd, frontendResult.outDir)}`,
				);
				// The graph step's drops and deferrals are printed, never silently
				// swallowed: a relation that is declared but not navigable on the
				// client is something the author has to be able to see (charter I9).
				for (const warning of frontendResult.graph?.warnings ?? []) {
					printWarning(`frontend graph: ${warning}`);
				}
				for (const deferral of frontendResult.graph?.deferred ?? []) {
					printInfo(
						`frontend graph: no accessors for '${deferral.entity}' — ${deferral.reason}`,
					);
				}
			}
		}

		// Semantic model emission (SEM-2, ADR-045). Whole-set: renders the
		// declared `AggregateModel` — registry, analytics field tags, tables,
		// colByDbName and the composite catalog — from the FULL entity +
		// junction set in one pass, so it runs ONCE here, after the per-entity
		// Hygen loop. Gated on `generate.semantic === true`; off by default.
		//
		// Warn-but-don't-fail, like the frontend emitter and UNLIKE the relations
		// manifest: no emitted file imports the semantic model, so a failure here
		// does not stop the generated project from compiling.
		let semanticResult: { outDir: string; written: string[] } | null = null;
		if (isSemanticEnabled(ctx)) {
			try {
				const emitted = regenerateSemanticModel({ ctx, entitiesDir, generatedDir });
				if (emitted.skip !== undefined) {
					if (!isJsonMode()) {
						printInfo(`semantic model skipped — ${emitted.skip}`);
					}
				} else {
					semanticResult = {
						outDir: emitted.result.outDir,
						written: emitted.result.written,
					};
					if (!isJsonMode()) {
						for (const warning of emitted.result.warnings) {
							printWarning(`semantic: ${warning}`);
						}
					}
				}
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				if (!isJsonMode()) {
					printWarning(`semantic model emission failed — ${msg}`);
				}
			}
		}

		// Provider module emission (RFC-0001 §2, Track D · D2). Emits one
		// `<slug>.provider.module.ts` per `definitions/providers/*.yaml`, from the
		// set the pre-flight loaded and validated (a blocking issue already
		// stopped the run). Skips cleanly when no providers dir exists, so
		// projects without integrations see no change.
		const providerOutputRoot = path.join(layout.backendSrc, 'integrations/providers');
		let providerResult: ReturnType<typeof emitProviderModules>;
		try {
			providerResult = generating(providerOutputRoot, () =>
				emitProviderModules(providerSet, {
					outputRoot: providerOutputRoot,
					mode: runtimeMode,
				}),
			);
		} catch (err: unknown) {
			return reportRegenerationFailure('entity new', err);
		}
		if (!providerResult.skipped && !isJsonMode()) {
			printInfo(
				`provider modules regenerated (${providerResult.written.length}) → ${providerOutputRoot}`,
			);
		}

		// Adapter / module / barrel / surface-aggregator emission (RFC-0001 §2/§4,
		// Track D · D3). Runs only when provider emission produced modules (no
		// providers dir ⇒ provider step skipped ⇒ nothing to adapt). Emit-once
		// scaffolds are never overwritten; @generated files re-emit each run. A
		// provider surface with no surface package (Track C) is skipped with a
		// reason, not an error.
		const adapterOutputRoot = integrationsRoot(layout);
		if (!providerSet.skipped) {
			let adapterResult: ReturnType<typeof emitAdapters>;
			try {
				adapterResult = generating(adapterOutputRoot, () => {
					// An invalid entity is a pre-flight rejection; reaching here with one is the
					// whole-set invariant (#915), not a file to drop from the adapters.
					const loadedEntityDefs = loadEntitiesFromYaml(listEntityYamls(entitiesDir, nonEntityDirs));
					if (loadedEntityDefs.failures.length > 0) {
						throw invalidDefinitionError(loadedEntityDefs.failures[0]);
					}
					const entityDefs = loadedEntityDefs.successes.map((s) => s.definition);
					// The consumer's tsconfig aliases (resolved for the provider import
					// pre-flight) make the assembly's entity repo/module imports prefer
					// the project's `@modules/...`-style alias.
					return emitAdapters({
						providers: providerSet.loaded,
						entities: entityDefs,
						outputRoot: adapterOutputRoot,
						backendSrcAbs: layout.backendSrc,
						modulesAbs: layout.modules,
						aliases: tsAliases?.aliases ?? {},
						mode: runtimeMode,
						tenancyColumn: TenancyConfigSchema.parse(ctx.config?.tenancy ?? {}).column,
					});
				});
			} catch (err: unknown) {
				return reportRegenerationFailure('entity new', err);
			}
			if (!isJsonMode()) {
				if (adapterResult.written.length || adapterResult.scaffoldsWritten.length) {
					printInfo(
						`adapter codegen: ${adapterResult.scaffoldsWritten.length} scaffold(s) + ${adapterResult.written.length} @generated → ${adapterOutputRoot}`,
					);
				}
				if (adapterResult.assembliesWritten.length || adapterResult.tokensWritten.length) {
					printInfo(
						`integration assembly codegen: ${adapterResult.assembliesWritten.length} module(s) + ${adapterResult.tokensWritten.length} tokens file(s) + ${adapterResult.integrationAggregatorsWritten.length} aggregator(s)`,
					);
				}
				if (adapterResult.changeEmittersWritten.length) {
					printInfo(
						`integration change-emitters (emit_changes): ${adapterResult.changeEmittersWritten.length} emitter(s)`,
					);
				}
				for (const s of adapterResult.scaffoldsSkipped) {
					printInfo(`skipped scaffold ${s} (author-owned)`);
				}
				for (const s of adapterResult.skippedSurfaces) {
					printWarning(`adapter codegen: ${s.reason} (provider ${s.provider})`);
				}
				for (const s of adapterResult.skippedAssemblies) {
					printWarning(`integration assembly: ${s.reason}`);
				}
			}
		}

		// Jobs handler emission (RFC-0005 #7). Runs LAST among the integration
		// steps: the per-arm `runArm*` seam wires the assembly's
		// ExecuteIntegrationUseCase, so the assemblies must exist first. The
		// scheduled-event + bridge-trigger contributions already rode the event /
		// bridge codegen above (from the early `jobLoad`); this step only writes the
		// `@generated` base (reflow) + emit-once subclass per job into
		// `<backend_src>/jobs/`.
		if (jobLoad.jobs.length > 0) {
			let jobEmit: ReturnType<typeof emitJobHandlers>;
			try {
				jobEmit = generating(bridgeHandlersDir, () =>
					emitJobHandlers({
						jobs: jobLoad.jobs,
						jobsHandlersDir: bridgeHandlersDir,
						mode: runtimeMode,
						// The registry was written with the barrel, before these files: list them in it now.
						...(barrel.emitted.includes('jobs') ? { registryDir: generatedDir } : {}),
					}),
				);
			} catch (err: unknown) {
				return reportRegenerationFailure('entity new', err);
			}
			if (!isJsonMode()) {
				printInfo(
					`jobs: emitted ${jobEmit.basesWritten.length} handler base(s); ` +
						`${jobEmit.scaffoldsWritten.length} scaffold(s) written, ` +
						`${jobEmit.scaffoldsSkipped.length} kept`,
				);
			}
		}

		if (isJsonMode()) {
			printJson({
				command: 'entity new',
				...clientCheck,
				totals: {
					succeeded: succeeded.length,
					failed: failed.length,
				},
				succeeded,
				failed,
				barrels: {
					modules: barrelResult.modulesBarrel,
					schema: barrelResult.schemaBarrel,
					entityCount: barrelResult.entityCount,
				},
				eventCodegen: {
					outputDir: eventCodegenResult.outputDir,
					eventCount: eventCodegenResult.eventCount,
					written: eventCodegenResult.written,
					files: eventCodegenResult.files.map((f) => ({
						name: f.name,
						outputPath: f.outputPath,
					})),
				},
				bridgeRegistry: {
					outputDir: bridgeRegistryResult.outputDir,
					triggerCount: bridgeRegistryResult.triggerCount,
					eventTypeCount: bridgeRegistryResult.eventTypeCount,
					written: bridgeRegistryResult.written,
				},
				orchestration: {
					outputRoot: orchestrationResult.outputRoot,
					written: orchestrationResult.written,
					patterns: orchestrationResult.patterns.map((p) => ({
						name: p.patternName,
						slug: p.slug,
					})),
					files: orchestrationResult.files.map((f) => ({
						name: f.name,
						relativePath: f.relativePath,
					})),
				},
				frontend: frontendResult
					? {
							outDir: frontendResult.outDir,
							written: frontendResult.written,
							fileCount: frontendResult.written.length,
						}
					: null,
				access: accessStep.report,
				sync: syncStep.report,
				emits: {
					warnings: emitsWarnings.map((w) => ({
						entity: w.entity ?? null,
						type: w.type,
						message: w.message,
					})),
					errors: emitsErrors.map((e) => ({
						entity: e.entity ?? null,
						type: e.type,
						message: e.message,
					})),
				},
			});
		} else {
			const total = validated.length + invalid.length;
			console.log('');
			if (failed.length === 0) {
				printSuccess(`${total} entities · ${succeeded.length} succeeded`);
			} else {
				printWarning(
					`${total} entities · ${succeeded.length} succeeded · ${failed.length} failed`
				);
			}
			printInfo(
				`barrels regenerated (${barrelResult.entityCount} entities) → ${path.relative(ctx.cwd, barrelResult.modulesBarrel)}, ${path.relative(ctx.cwd, barrelResult.schemaBarrel)}`
			);
			printInfo(
				`event codegen regenerated (${eventCodegenResult.eventCount} events) → ${path.relative(ctx.cwd, eventCodegenResult.outputDir)}`
			);
			if (orchestrationResult.patterns.length > 0) {
				printInfo(
					`orchestration regenerated (${orchestrationResult.patterns.length} patterns, ${orchestrationResult.files.length} files) → ${path.relative(ctx.cwd, orchestrationResult.outputRoot)}`,
				);
			}
			if (frontendResult) {
				printInfo(
					`frontend regenerated (${frontendResult.written.length} files) → ${path.relative(ctx.cwd, frontendResult.outDir)}`,
				);
			}
			if (semanticResult) {
				printInfo(
					`semantic model regenerated (${semanticResult.written.length} files) → ${path.relative(ctx.cwd, semanticResult.outDir)}`,
				);
			}
			if (relationsResult) {
				printInfo(
					`relations manifest regenerated → ${path.relative(ctx.cwd, relationsResult.file)}`,
				);
			}
		}

		return failed.length === 0 && !relationsFailed && !frontendFailed && accessStep.ok && syncStep.ok ? 0 : 1;
	}
}

// ---------------------------------------------------------------------------
// EntityListCommand
// ---------------------------------------------------------------------------

export class EntityListCommand extends Command {
	static paths = [['entity', 'list']];
	static usage = Command.Usage({
		description: 'List defined entities as a table',
	});

	pattern = Option.String('--pattern', { required: false });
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

		const layout = projectLayout(ctx.cwd, ctx.config);
		if (!fs.existsSync(layout.entities)) {
			printError(`Entities directory not found: ${layout.entities} (paths.entities)`);
			return 1;
		}

		const files = listEntityYamls(layout.entities, layout.nonEntityDirs);
		const rows = files
			.map(summarizeEntityFile)
			.filter((r): r is EntitySummaryRow => r !== null)
			.filter((r) => (this.pattern ? r.pattern === this.pattern : true));

		if (isJsonMode()) {
			printJson({
				command: 'entity list',
				entities: rows,
			});
			return 0;
		}

		if (this.format === 'tree') {
			const byPattern = new Map<string, EntitySummaryRow[]>();
			for (const r of rows) {
				const list = byPattern.get(r.pattern) ?? [];
				list.push(r);
				byPattern.set(r.pattern, list);
			}
			for (const [pat, list] of byPattern) {
				console.log(theme.system(pat));
				for (const r of list) {
					console.log(`  ${theme.muted(icons.bullet)} ${r.name}  ${theme.muted(`${r.fields} fields`)}`);
				}
			}
			return 0;
		}

		// plain
		const nameW = Math.max(4, ...rows.map((r) => r.name.length));
		const patW = Math.max(7, ...rows.map((r) => r.pattern.length));
		console.log(
			theme.muted(
				`${padRight('NAME', nameW)}  ${padRight('PATTERN', patW)}  ${padRight('FIELDS', 8)} ${padRight('QUERIES', 8)}`
			)
		);
		for (const r of rows) {
			console.log(
				`${padRight(r.name, nameW)}  ${padRight(r.pattern, patW)}  ${padRight(String(r.fields), 8)} ${padRight(String(r.queries), 8)}`
			);
		}
		return 0;
	}
}

// ---------------------------------------------------------------------------
// EntityValidateCommand
// ---------------------------------------------------------------------------

export class EntityValidateCommand extends Command {
	static paths = [['entity', 'validate']];
	static usage = Command.Usage({
		description: 'Validate entity YAML definitions against the schema',
	});

	dir = Option.String({ required: false });
	strict = Option.Boolean('--strict', false);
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

		const targetDir = this.dir
			? path.resolve(ctx.cwd, this.dir)
			: projectLayout(ctx.cwd, ctx.config).entities;

		if (!fs.existsSync(targetDir)) {
			printError(`Directory not found: ${targetDir}`);
			return 1;
		}

		// App patterns (ADR-031) and app capabilities (ADR-041) resolve by name
		// in the validators below — load them into this process's registry
		// first, or every app pattern is reported as unknown. A file the loader
		// could not register is an error: the registry is partial (#667).
		const loaderIssues = patternLoadIssues(await loadAppPatternsForCli(ctx), ctx.cwd);

		const full = await analyzeDomain(targetDir, {
			nonEntityDirs: projectLayout(ctx.cwd, ctx.config).nonEntityDirs,
			tenancyColumn: TenancyConfigSchema.parse(ctx.config?.tenancy ?? {}).column,
			tablePrefix: TablesConfigSchema.parse(ctx.config?.tables ?? {}).prefix,
			syncMode: projectSyncMode(ctx.config),
		});

		const errors = [...loaderIssues, ...full.issues.filter((i) => i.severity === 'error')];
		const warnings = full.issues.filter((i) => i.severity === 'warning');

		if (isJsonMode()) {
			printJson({
				command: 'entity validate',
				directory: targetDir,
				valid: errors.length === 0,
				errors: errors.map((e) => ({ entity: e.entity, path: e.path, message: e.message })),
				warnings: warnings.map((w) => ({
					entity: w.entity,
					path: w.path,
					message: w.message,
				})),
			});
			if (errors.length > 0) return 1;
			if (this.strict && warnings.length > 0) return 1;
			return 0;
		}

		if (errors.length === 0) {
			printSuccess(`All entities validated — ${full.entities.length} checked`);
		} else {
			printError(`${errors.length} validation errors`);
			for (const e of errors) {
				console.log(`  ${theme.error(icons.error)} ${e.entity ?? e.path ?? ''}: ${e.message}`);
			}
		}
		if (warnings.length > 0) {
			for (const w of warnings) {
				printWarning(`${w.entity ?? w.path ?? ''}: ${w.message}`);
			}
		}

		if (errors.length > 0) return 1;
		if (this.strict && warnings.length > 0) return 1;
		return 0;
	}
}

// ---------------------------------------------------------------------------
// NounModule default export
// ---------------------------------------------------------------------------

const entityNoun: NounModule = {
	name: 'entity',
	commandClasses: [EntityNewCommand, EntityListCommand, EntityValidateCommand] as CommandClass[],
	summary,
	hints,
};

export default entityNoun;
