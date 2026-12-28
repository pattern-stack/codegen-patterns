/**
 * The whole-set steps (CLI-2 §2): everything `entity new` does after Hygen, in order, as one list per kind of target.
 * Each reads the whole project rather than one entity (the barrels, the relations manifest, the permissions, the feeds,
 * the events, …), so what one of them refuses is the run's problem, not a target's.
 *
 * **The list is run twice.** The pre-flight (`entity-render.ts`) runs every row with `dryRun`, before Hygen, and turns
 * each throw into a rejection; `entity new` then runs the same rows for real. So a dry run and `entity validate` say
 * what the real run would, and there is no second list to keep. A new step is a new row here and nothing else.
 *
 * What a row owes that:
 *
 * - under `dryRun` it builds everything it would write, and skips only the write (and the removal);
 * - it throws when the project can't be generated, with a message that names what is at fault, and prints nothing;
 * - it returns what the command reports. What a target has no use for returns null.
 */

import path from 'node:path';

import { integrationsRoot } from '../../config/integration-layout.js';
import { configOrDefaults } from '../../config/project-config.js';
import { emitsFrontend } from '../../derived/sync/index.js';
import { otherWiringScaffolds, removeOtherWiringFiles } from '../../emitters/composition/stale-files.js';
import { FRONTEND_DEP_OVERRIDES, FRONTEND_EMITTED_DEPS } from '../../emitters/frontend/deps.js';
import { emitFrontendSetWithGraph, loadFrontendEmitContext, type EmitFrontendSetResult } from '../../emitters/frontend/index.js';
import { _resetRegistryForTests, getAllOrchestrationPatterns } from '../../patterns/registry.js';
import type { JobDefinition } from '../../schema/job-definition.schema.js';
import { TenancyConfigSchema } from '../../schema/codegen-config.schema.js';
import { targetWiring, type TargetWiring } from '../../targets/apps.js';
import { targetPairRow } from '../../targets/pairs.js';
import { invalidDefinitionError } from '../../utils/definition-invariant.js';
import { listEntityYamls } from '../../utils/find-yaml-files.js';
import { generating } from '../../utils/generated-file.js';
import { rowFor } from '../../utils/keyed-row.js';
import { loadEntitiesFromYaml } from '../../utils/yaml-loader.js';
import { emitAdapters } from './adapter-emission-generator.js';
import { writeAppConfig } from './app-config-generator.js';
import { regenerateBarrels } from './barrel-generator.js';
import { generateBridgeRegistry, type ScannedTrigger } from './bridge-registry-generator.js';
import type { Context } from './context.js';
import { drizzleConfigWarning } from './drizzle-config.js';
import { notInstalled, otherVersionsInstalled } from './installed-package.js';
import { emitJobHandlers } from './emit-jobs.js';
import { collectMergedEvents, generateEventCodegen, type CollectMergedEventsOptions } from './event-codegen-generator.js';
import { buildJobBridgeTriggers, buildJobScheduledEvents } from './job-emission-generator.js';
import type { PlannedJobFiles } from './job-registry-generator.js';
import { generateOrchestrationModules } from './orchestration-generator.js';
import { loadAppPatternsForCli } from './pattern-globs.js';
import {
	bridgeInstalled,
	bridgeRegistryFile,
	eventsInstalled,
	jobsInstalled,
	writePatternStackComposition,
	writePatternStackIntegrations,
} from './pattern-stack-composition.js';
import { eventsGeneratedDir } from './pattern-stack-subsystems.js';
import { regenerateAccess } from './project-access.js';
import { regenerateOpenApiGroups } from './project-openapi-groups.js';
import { projectLayout, type ProjectLayout } from './project-layout.js';
import { regenerateSync } from './project-sync.js';
import { emitProviderModules, type ProviderSet } from './provider-module-generator.js';
import { regenerateRelationsManifest } from './relations-generator.js';
import { resolveRuntimeMode, type RuntimeMode } from './runtime-import.js';
import { isSemanticEnabled, regenerateSemanticModel, type SemanticGeneratorResult } from './semantic-generator.js';
import { regenerateSubsystemBarrel } from './subsystem-barrel-generator.js';
import { configuredSubsystemNames } from './subsystem-detect.js';

// ---------------------------------------------------------------------------
// What the steps read
// ---------------------------------------------------------------------------

/** What a run loads once, before the steps: the pre-flight's checked job and provider definitions. */
export interface LoadedDefinitions {
	jobs: readonly JobDefinition[];
	providers: ProviderSet;
	/** The consumer tsconfig's path aliases, which an emitted import prefers. */
	aliases: Record<string, string>;
}

export interface WholeSetInput extends LoadedDefinitions {
	ctx: Context;
	layout: ProjectLayout;
	mode: RuntimeMode;
	/** Where every event is declared: the events and entity YAMLs, and the ticks the YAML jobs' schedules add. */
	eventSources: CollectMergedEventsOptions;
	/** The bridge triggers the YAML jobs add to the ones the job files declare. */
	jobTriggers: ScannedTrigger[];
	/** The YAML jobs' files this run writes: the job registry lists their exports, whether or not they are on disk yet. */
	plannedJobs: PlannedJobFiles;
}

/** Whether a wiring writes the YAML jobs' files when the jobs subsystem isn't installed. */
const WRITES_JOB_FILES: Readonly<Record<TargetWiring, (ctx: Context) => boolean>> = {
	nest: () => true,
	'pattern-stack': jobsInstalled,
};

function jobHandlers(input: Pick<WholeSetInput, 'ctx' | 'layout' | 'mode' | 'jobs'>, dryRun: boolean) {
	const wiring = targetWiring(configOrDefaults(input.ctx.config).target);
	if (input.jobs.length === 0 || !rowFor('target.wiring', WRITES_JOB_FILES, wiring)(input.ctx)) return null;
	return emitJobHandlers({ jobs: [...input.jobs], jobsHandlersDir: input.layout.jobHandlers, mode: input.mode, wiring, dryRun });
}

export function wholeSetInput(ctx: Context, loaded: LoadedDefinitions): WholeSetInput {
	const layout = projectLayout(ctx.cwd, ctx.config);
	const base = { ctx, layout, mode: resolveRuntimeMode(ctx.config), ...loaded };
	return {
		...base,
		eventSources: {
			entitiesDir: layout.entities,
			nonEntityDirs: layout.nonEntityDirs,
			eventsDir: layout.eventsDir,
			extraSugarEvents: loaded.jobs.flatMap(buildJobScheduledEvents),
		},
		jobTriggers: loaded.jobs.flatMap((j) => buildJobBridgeTriggers(j, path.join(layout.jobsDir, `${j.type}.yaml`))),
		plannedJobs: jobHandlers(base, true)?.files ?? new Map(),
	};
}

// ---------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------

export interface StepOptions {
	dryRun: boolean;
}

export interface WholeSetStep<T> {
	/** The file or folder the step writes: what a failure is about when no write inside it named its own. */
	output(input: WholeSetInput): string;
	run(input: WholeSetInput, opts: StepOptions): T | Promise<T>;
	/** Every file a run of the step writes, read from what it returned (GIT-1: the git check protects them). */
	files(result: T): readonly string[];
}

const step = <T>(
	output: WholeSetStep<T>['output'],
	run: WholeSetStep<T>['run'],
	files: WholeSetStep<T>['files'],
): WholeSetStep<T> => ({ output, run, files });
const generated = ({ layout }: WholeSetInput) => layout.generated;

/** The barrels (ADR-017, SCHEMA-1): total, so deleting a YAML and running again removes its lines. */
const barrels = (kind: { modulesBarrel: boolean; junctions: boolean }) =>
	step(generated, async ({ ctx, layout }, { dryRun }) => {
		const written = await regenerateBarrels({
			ctx,
			entitiesDir: layout.entities,
			nonEntityDirs: layout.nonEntityDirs,
			generatedDir: layout.generated,
			...kind,
			dryRun,
		});
		// `schema.ts` has the subsystems' tables from here on, so an older config that names their file reads them twice, and
		// this is the moment it can be taken out without a migration that drops them (SCHEMA-1).
		const configWarning = dryRun ? null : drizzleConfigWarning(ctx);
		return { ...written, warnings: configWarning === null ? [] : [configWarning] };
	}, (r) => r.files);

/**
 * `<generated>/sync/electric.sql` and the feeds' routes (SYNC-1, SYNC-2), under every target: it is read by a database,
 * and a project that moves to one Electric cannot follow loses the file an earlier run wrote.
 */
const sync = step(generated, ({ ctx }, { dryRun }) => regenerateSync({ ctx, dryRun }), (r) => r.report.files);

/** The relations manifest, the include allowlist and `public.ts` (REL-1, REL-2, HTTP-1): one graph over the whole set. */
const relations = step(
	generated,
	({ ctx, layout }, { dryRun }) =>
		regenerateRelationsManifest({ ctx, entitiesDir: layout.entities, generatedDir: layout.generated, dryRun }),
	(r) => [r.file, r.includesFile, r.publicFile],
);

/** `<generated>/permissions.ts` and `ACCESS.md` (ACCESS-1). */
const access = step(generated, ({ ctx }, { dryRun }) => regenerateAccess({ ctx, dryRun }), (r) => [r.permissionsFile, r.docFile]);

/** `<generated>/openapi-groups.ts`: the API document's tags and groups, for both wirings (OPENAPI-GROUPS). */
const openapiGroups = step(generated, ({ ctx }, { dryRun }) => regenerateOpenApiGroups({ ctx, dryRun }), (r) => [r.file]);

/** The event set (EVT-3, S-1): the event types, their schemas, the registry and the typed bus. */
const events = (wiring: TargetWiring, wanted: (ctx: Context) => boolean) =>
	step(
		({ ctx, layout }) => eventsGeneratedDir(ctx, layout.generated),
		async ({ ctx, layout, mode, eventSources }, { dryRun }) => {
			if (!wanted(ctx)) return null;
			const result = await generateEventCodegen({
				...eventSources,
				outputDir: eventsGeneratedDir(ctx, layout.generated),
				mode,
				wiring,
				dryRun,
			});
			// The pre-flight refused these with their files; one here means a YAML changed since, and nothing was written.
			const errors = result.issues.filter((i) => i.severity === 'error');
			if (errors.length > 0) throw new Error(errors.map((i) => i.message).join('\n'));
			return result;
		},
		(r) => r?.files.map((f) => f.outputPath) ?? [],
	);

/** Where the Nest bridge registry goes, per runtime mode (ADR-037), and whether the config installs the bridge. */
const bridge = (wiring: TargetWiring, wanted: (ctx: Context) => boolean) =>
	step(
		({ ctx, layout }) => path.dirname(bridgeRegistryFile(ctx, layout.generated)),
		({ ctx, layout, mode, eventSources, jobTriggers }, { dryRun }) =>
			wanted(ctx)
				? generateBridgeRegistry({
						handlersDir: layout.jobHandlers,
						// This run's events, not the last run's `registry.ts`.
						events: collectMergedEvents(eventSources).events,
						outputDir: path.dirname(bridgeRegistryFile(ctx, layout.generated)),
						mode,
						bridgeInstalled: configuredSubsystemNames(ctx.config as Record<string, unknown> | null | undefined).includes('bridge'),
						extraTriggers: jobTriggers,
						wiring,
						dryRun,
					})
				: null,
		(r) => r?.files.map((f) => f.outputPath) ?? [],
	);

/** The YAML jobs' files (RFC-0005): each job's generated base, and the author's file when there is none yet. */
const jobs = step(
	({ layout }) => layout.jobHandlers,
	(input, { dryRun }) => jobHandlers(input, dryRun),
	(r) => [...(r?.files.keys() ?? [])],
);

/** Going Nest: what an earlier pattern-stack run left (PW-3a). The author's own scaffolds stay, and are named. */
const otherWiring = step(generated, ({ layout }, { dryRun }) => {
	const integrationsDir = integrationsRoot(layout);
	return {
		removed: removeOtherWiringFiles({ wiring: 'nest', modulesDir: layout.modules, generatedDir: layout.generated, integrationsDir, dryRun }),
		scaffolds: otherWiringScaffolds('nest', integrationsDir),
	};
}, () => []);

/** `<generated>/subsystems.ts`, `app-config.ts` and the job registry: from the installed subsystems and their config. */
const subsystems = step(
	generated,
	({ ctx, layout, plannedJobs }, { dryRun }) => regenerateSubsystemBarrel({ ctx, generatedDir: layout.generated, plannedJobs, dryRun }),
	(r) => r.files,
);

/** The orchestration patterns' modules (ADR-032). The registry is reloaded, so a removed pattern file is gone from it. */
const orchestration = step(
	({ layout }) => layout.orchestration,
	async ({ ctx, layout }, { dryRun }) => {
		_resetRegistryForTests({ includeLibrary: false });
		await loadAppPatternsForCli(ctx);
		return generateOrchestrationModules({ patterns: getAllOrchestrationPatterns(), outputRoot: layout.orchestration, dryRun });
	},
	// With no pattern nothing is written, the root barrel in the plan included.
	(r) => (r.patterns.length > 0 ? r.files.map((f) => f.outputPath) : []),
);

/**
 * What the browser's package still needs before the generated tree compiles, a sentence each. `bun add` with no version is no help
 * there: npm's newest `@pattern-stack/frontend-patterns` may be older than the one the tree is written for.
 */
function frontendNeeds(cwd: string, frontendSrc: string): string[] {
	const packages = Object.entries(FRONTEND_EMITTED_DEPS).map(([name, range]) => `${name}@${range}`);
	const missing = notInstalled(packages, frontendSrc);
	const at = path.relative(cwd, path.dirname(frontendSrc)) || '.';
	return [
		...(missing.length === 0
			? []
			: [`The generated frontend needs packages that aren't installed. In ${at}, put ${JSON.stringify(FRONTEND_DEP_OVERRIDES)} under "overrides" in package.json, then run \`bun add ${missing.map((one) => `'${one}'`).join(' ')}\`.`]),
		...otherVersionsInstalled(packages, frontendSrc),
	];
}

/** The frontend tree (ADR-038), when the project has one: complete files, from the whole set. */
const frontend = step(
	({ layout }) => layout.frontendSrc,
	({ ctx, layout }, { dryRun }): ({ skip: string } | (EmitFrontendSetResult & { skip?: undefined; outDir: string; needs: string[] })) | null => {
		if (!emitsFrontend(ctx.config) || ctx.config === null) return null;
		const loaded = loadFrontendEmitContext(ctx.cwd, ctx.config, { entitiesDir: layout.entities });
		if (loaded.skip !== undefined) return { skip: loaded.skip };
		return { outDir: loaded.outDir, needs: frontendNeeds(ctx.cwd, layout.frontendSrc), ...emitFrontendSetWithGraph(loaded.ctx, loaded.outDir, { dryRun }) };
	},
	(r) => (r === null || r.skip !== undefined ? [] : r.written),
);

/**
 * The semantic model (SEM-2, ADR-045), when it is switched on. The one step whose failure is a warning, not a refusal:
 * nothing generated imports the model, so the project still compiles without it.
 */
const semantic = step(generated, ({ ctx, layout }, { dryRun }): SemanticGeneratorResult | { failed: string } | null => {
	if (!isSemanticEnabled(ctx)) return null;
	try {
		return regenerateSemanticModel({ ctx, entitiesDir: layout.entities, generatedDir: layout.generated, dryRun });
	} catch (err: unknown) {
		return { failed: err instanceof Error ? err.message : String(err) };
	}
}, (r) => {
	if (r === null || 'failed' in r || r.result === undefined) return [];
	const { outDir, contents } = r.result;
	return Object.keys(contents).map((f) => path.join(outDir, f));
});

const providersRoot = ({ layout }: WholeSetInput) => path.join(layout.backendSrc, 'integrations/providers');

/** One Nest module per provider YAML (RFC-0001). */
const providers = step(providersRoot, (input, { dryRun }) =>
	emitProviderModules(input.providers, { outputRoot: providersRoot(input), mode: input.mode, dryRun }),
	(r) => r.written,
);

/** The adapters, sinks and assembly modules per (surface, provider, entity) (RFC-0001/2/3), when there are providers. */
const adapters = step(
	({ layout }) => integrationsRoot(layout),
	({ ctx, layout, mode, aliases, providers: set }, { dryRun }) => {
		if (set.skipped) return null;
		const { successes, failures } = loadEntitiesFromYaml(listEntityYamls(layout.entities, layout.nonEntityDirs));
		if (failures.length > 0) throw invalidDefinitionError(failures[0]!);
		return emitAdapters({
			providers: set.loaded,
			entities: successes.map((s) => s.definition),
			outputRoot: integrationsRoot(layout),
			backendSrcAbs: layout.backendSrc,
			modulesAbs: layout.modules,
			aliases,
			mode,
			tenancyColumn: TenancyConfigSchema.parse(ctx.config?.tenancy ?? {}).column,
			dryRun,
		});
	},
	// Not the scaffolds it skips: an author's file is written once.
	(r) =>
		r === null
			? []
			: [
					...r.written,
					...r.scaffoldsWritten,
					...r.assembliesWritten,
					...r.changeEmittersWritten,
					...r.tokensWritten,
					...r.integrationAggregatorsWritten,
				],
);

/** Pattern-stack's `app-config.ts` (CFG-1), which Nest's subsystem barrel writes with itself. */
const appConfig = step(
	generated,
	({ ctx, layout }, { dryRun }) => writeAppConfig(layout.generated, ctx.config, { dryRun }),
	(file) => [file],
);

/** The providers' and surfaces' systems, the adapters and the sinks (S-3); the composition lists the systems. */
const integrations = step(
	({ layout }) => integrationsRoot(layout),
	({ ctx, layout, aliases }, { dryRun }) =>
		writePatternStackIntegrations(ctx, { entitiesDir: layout.entities, generatedDir: layout.generated, aliases, dryRun }),
	(r) => (r === null ? [] : [...r.written, ...r.scaffoldsWritten]),
);

/** The composition (PW-3): a module per context, the systems, the settings, the commands, the HTTP app. */
const composition = step(
	generated,
	({ ctx, plannedJobs }, { dryRun }) => writePatternStackComposition(ctx, { plannedJobs, dryRun }),
	(r) => [...r.files.map((f) => f.path), ...(r.envExample === null ? [] : [r.envExample])],
);

const always = () => true;

/**
 * **The one list.** A storage-only target (`layers: 'storage'` on its `TARGET_PAIRS` row, TGT-2b) has tables and nothing
 * that reads them yet; Nest and pattern-stack are the two wirings.
 */
export const WHOLE_SET_STEPS = {
	storage: { barrels: barrels({ modulesBarrel: false, junctions: false }), sync },
	nest: {
		barrels: barrels({ modulesBarrel: true, junctions: true }),
		sync,
		relations,
		access,
		openapiGroups,
		otherWiring,
		subsystems,
		events: events('nest', always),
		bridge: bridge('nest', always),
		orchestration,
		frontend,
		semantic,
		providers,
		adapters,
		jobs,
	},
	'pattern-stack': {
		barrels: barrels({ modulesBarrel: false, junctions: true }),
		sync,
		relations,
		access,
		openapiGroups,
		events: events('pattern-stack', eventsInstalled),
		appConfig,
		// Before the composition, whose job registry and `jobDeps` module read the job files.
		jobs,
		// Reads the job files' triggers; the events system's drain imports what it writes.
		bridge: bridge('pattern-stack', bridgeInstalled),
		integrations,
		composition,
		// Nothing under an app with no HTTP (`emitsFrontend`, the `TARGET_APPS` row).
		frontend,
	},
} as const;

export type WholeSetTarget = keyof typeof WHOLE_SET_STEPS;

/** What `junction new` runs of them: what a junction changes, and its parents re-rendered. Nothing else reads it. */
export const JUNCTION_STEPS = {
	nest: pick(WHOLE_SET_STEPS.nest, 'barrels', 'relations', 'access', 'openapiGroups', 'sync'),
	'pattern-stack': pick(WHOLE_SET_STEPS['pattern-stack'], 'barrels', 'relations', 'access', 'openapiGroups', 'sync', 'composition'),
} as const;

function pick<T extends object, K extends keyof T>(from: T, ...keys: K[]): Pick<T, K> {
	return Object.fromEntries(keys.map((k) => [k, from[k]])) as Pick<T, K>;
}

/** Every file the steps would write, from the results of their dry run. A step the results don't hold wrote nothing. */
export function plannedFiles(steps: Steps, results: object): string[] {
	const of = results as Record<string, unknown>;
	return Object.entries(steps).flatMap(([name, s]) => (name in of ? [...s.files(of[name])] : []));
}

/** The project's list: by its database's layers, then its wiring. */
export function wholeSetTarget(ctx: Context): WholeSetTarget {
	const { target } = configOrDefaults(ctx.config);
	return targetPairRow(target).layers === 'storage' ? 'storage' : targetWiring(target);
}

// ---------------------------------------------------------------------------
// Running them
// ---------------------------------------------------------------------------

type Steps = Readonly<Record<string, WholeSetStep<unknown>>>;

/** What each step returned, by its name in the list. */
export type StepResults<S> = { [K in keyof S]: S[K] extends WholeSetStep<infer T> ? T : never };

/** A target with its steps' results: what a report is written from. */
export type WholeSetResults = {
	[T in WholeSetTarget]: { target: T; results: StepResults<(typeof WHOLE_SET_STEPS)[T]> };
}[WholeSetTarget];

const runStep = (step: WholeSetStep<unknown>, input: WholeSetInput, opts: StepOptions): Promise<unknown> =>
	generating(step.output(input), async () => step.run(input, opts));

/** Run the steps for real, in order. The first that fails throws a `GeneratedFileError` naming its file (JOBS-0, #655). */
export async function runSteps<S extends Steps>(steps: S, input: WholeSetInput): Promise<StepResults<S>> {
	const results: Record<string, unknown> = {};
	for (const [name, step] of Object.entries(steps)) results[name] = await runStep(step, input, { dryRun: false });
	return results as StepResults<S>;
}

/** The project's whole list, for real. */
export async function runWholeSet(input: WholeSetInput): Promise<WholeSetResults> {
	const target = wholeSetTarget(input.ctx);
	return { target, results: await runSteps(rowFor('target', WHOLE_SET_STEPS, target), input) } as WholeSetResults;
}

/** The project's whole list on a dry run: every step runs, whatever the ones before it said, and each refusal is kept. */
export async function planWholeSet(input: WholeSetInput): Promise<{ plan: WholeSetResults; refusals: Error[] }> {
	const target = wholeSetTarget(input.ctx);
	const steps: Steps = rowFor('target', WHOLE_SET_STEPS, target);
	const results: Record<string, unknown> = {};
	const refusals: Error[] = [];
	for (const [name, step] of Object.entries(steps)) {
		try {
			results[name] = await runStep(step, input, { dryRun: true });
		} catch (err: unknown) {
			refusals.push(err instanceof Error ? err : new Error(String(err)));
		}
	}
	return { plan: { target, results } as WholeSetResults, refusals };
}
