/**
 * The per-target half of `entity new` — its pre-flight and its hygen loop —
 * shared with `junction new`, which re-renders a junction's two parents through
 * exactly this path (JUNC-0, #678): a parent's service + module carry the
 * junction fan-out, rendered by the parent's own templates, so `junction new`
 * regenerates the parents rather than injecting into them. One render path for
 * an entity, whichever command asks for it.
 *
 * `entity new` = `preflightEntityTargets` + `renderEntityTargets` + its
 * whole-set steps (`whole-set-steps.ts`). `junction new` runs the few of them a
 * junction changes (`JUNCTION_STEPS`).
 *
 * **The pre-flight is the one verdict on a project** (CLI-2 §2, #925):
 * everything `entity new` refuses, it refuses here, before anything is written,
 * and `entity validate` and `--dry-run` are the same call. A new check goes in
 * the list that fits it, and nowhere else: a rule over the YAML set here, a
 * rule about one entity's output in its prompt, a whole-set file's own refusal
 * in its step.
 */

import fs from 'node:fs';

import { loadEntityFromYaml, loadEntitiesFromYaml } from '../../utils/yaml-loader.js';
import { junctionsDirFor } from '../../config/junctions-dir.js';
import { junctionSetIssues, loadJunctionSet } from '../../parser/load-junctions.js';
import { validateRolesForGeneration } from '../../roles/validate-roles.js';
import { loadAppPatternsForCli, patternLoadRejections } from './pattern-globs.js';
import type { Context } from './context.js';
import { invokeEntityNew } from './hygen.js';
import { collectMergedEvents } from './event-codegen-generator.js';
import { validateEntityEmits } from '../../parser/validate-emits.js';
import { eavIsRemovedNext, validateCustomFields } from '../../parser/validate-custom-fields.js';
import { inheritanceCounterparts, validateInheritance } from '../../parser/validate-inheritance.js';
import { validateIndexNames } from '../../parser/validate-index-names.js';
import { validateLinks } from '../../parser/validate-links.js';
import { validateUniques } from '../../parser/validate-uniques.js';
import { validateParts } from '../../parser/validate-parts.js';
import { validateSharedDeletes } from '../../parser/validate-shared-deletes.js';
import { validateSyncDeletes } from '../../parser/validate-sync-deletes.js';
import { validateSyncedNames } from '../../parser/validate-synced-names.js';
import { validatePeople } from '../../parser/validate-people.js';
import { validateReferences } from '../../parser/validate-references.js';
import { validateTenancy, type TenancyCheck } from '../../parser/validate-tenancy.js';
import { validateVersions } from '../../parser/validate-versions.js';
import type { TenancyProject } from '../../schema/tenant-entity.js';
import { TenancyConfigSchema } from '../../schema/codegen-config.schema.js';
import { finderIssues } from '../../derived/api/entity.js';
import { projectSyncMode } from '../../derived/sync/index.js';
import {
	loadProviderSet,
	resolveTsconfigAliases,
	collectEntitySurfaces,
	type ProviderSet,
} from './provider-module-generator.js';
import { integrationSurfaces } from './adapter-emission-generator.js';
import { servingProviders } from './pattern-stack-integrations.js';
import { rowFor } from '../../utils/keyed-row.js';
import { resolveRuntimeMode, type RuntimeMode } from './runtime-import.js';
import { loadEntities } from '../../parser/load-entities.js';
import { TablesConfigSchema } from '../../schema/codegen-config.schema.js';
import { entityTableOwners, sqlTableCollisionMessage, sqlTableCollisions, type SqlTableOwner } from '../../config/table-naming.js';
import { junctionTableName } from '../../config/junction-naming.js';
import { configOrDefaults } from '../../config/project-config.js';
import { isPatternStackWiring, targetWiring, type TargetWiring } from '../../targets/apps.js';
import { GeneratedFileError, isForeignError } from '../../utils/generated-file.js';
import { subsystemsWithTables } from './subsystem-schema-generator.js';
import { SUBSYSTEM_TABLES, subsystemTableOwners } from './subsystem-tables.js';
import { listEntityYamls } from '../../utils/find-yaml-files.js';
import type { AnalysisIssue, ParsedEntity } from '../../analyzer/types.js';
import { targetPairRow } from '../../targets/pairs.js';
import { AccessIssuesError } from './project-access.js';
import { projectLayout } from './project-layout.js';
import { loadJobs } from '../../parser/load-jobs.js';
import { jobLoadRejections, jobSubsystemRejections } from './emit-jobs.js';
import { isSubsystemInstalled, resolveInstalledSubsystems, type SubsystemName } from './subsystem-detect.js';
import { issueRejections, textRejection, type RejectionEntry, type RunRejection } from './run-rejections.js';
import { broadcastGatewayRejections } from './broadcast-check.js';
import { openControllerRejections } from './open-controller-check.js';
import { scopedClientRejections } from './database-file.js';
import { bridgePrerequisite } from './pattern-stack-subsystems.js';
import { relationshipFileRejections } from './removed-relationship-kind.js';
import { renderInputRejections } from './render-inputs.js';
import { planWholeSet, wholeSetInput, type WholeSetInput, type WholeSetResults } from './whole-set-steps.js';
import { classGraphRejections } from './class-graph-check.js';
import { syncRejections } from './project-sync.js';
import { exposureRejections } from './project-exposure.js';
import type { RelationsConfigInput } from '../../emitters/relations/load-context.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { isJsonMode } from '../ui/json.js';

export interface EntityTarget {
	file: string;
	name: string;
}

export interface EntityPreflight {
	/** Targets that passed every per-target check — hygen renders these. */
	validated: EntityTarget[];
	/** Per-target rejections (`emits:`, `roles:`, and what is rendered from a target that has one). */
	invalid: RunRejection[];
	/** Run-level rejections: the run stops before hygen whatever `--continue-on-error` says. */
	runRejections: RunRejection[];
	/** What the entities say of each other that generation goes past: a reference nothing holds to its tenant (KEY-1), a link whose scope is not its ends' (PART-3). */
	modelWarnings: string[];
	emitsErrors: AnalysisIssue[];
	emitsWarnings: AnalysisIssue[];
	/** What the whole-set steps read, loaded once here. */
	input: WholeSetInput;
	/** What each whole-set step would do: a dry run's report. Null when the run was refused. */
	plan: WholeSetResults | null;
}

/** The SQL tables the project's own YAML declares, for the one-table-one-owner check (TABLE-0). */
function definedTableOwners(
	entities: readonly ParsedEntity[],
	junctions: ReturnType<typeof loadJunctionSet>['junctions'],
	tablePrefix: string,
): SqlTableOwner[] {
	return [
		...entities.flatMap(entityTableOwners),
		...junctions.map((j) => ({
			table: junctionTableName(j.tableSource, tablePrefix),
			owner: `junction '${j.name}'`,
			file: j.file,
		})),
	];
}

/**
 * Why a subsystem can't be installed here: the project's YAML already declares a table it brings, its own or one its
 * tables reference (SCHEMA-1). Null when none does. A YAML that doesn't load is `entity new`'s to report.
 */
export function subsystemTableRefusal(ctx: Context, name: SubsystemName): string | null {
	const row = SUBSYSTEM_TABLES[name];
	if (row === null || targetPairRow(configOrDefaults(ctx.config).target).layers === 'storage') return null;
	const layout = projectLayout(ctx.cwd, ctx.config);
	const tablePrefix = TablesConfigSchema.parse(ctx.config?.tables ?? {}).prefix;
	const collisions = sqlTableCollisions([
		...definedTableOwners(
			loadEntities(layout.entities, { tablePrefix, nonEntityDirs: layout.nonEntityDirs }).entities,
			loadJunctionSet(junctionsDirFor(ctx.cwd)).junctions,
			tablePrefix,
		),
		...subsystemTableOwners([name, ...(row.references ?? [])]),
	]).filter((c) => c.owners.some((o) => o.file === null));
	return collisions.length === 0 ? null : collisions.map(sqlTableCollisionMessage).join('\n');
}

/** Whether an import of a subsystem's runtime resolves only once it is installed. `package` mode ships every one. */
const RUNTIME_NEEDS_INSTALL: Record<RuntimeMode, boolean> = { vendored: true, package: false };

/**
 * The subsystems the files of a provider that serves a surface import, by wiring: Nest's adapter types its strategy from
 * `auth`, a pattern-stack one from the provider's own factory.
 */
const PROVIDER_IMPORTS: Record<TargetWiring, readonly SubsystemName[]> = { nest: ['auth', 'integration'], 'pattern-stack': ['integration'] };

/**
 * Vendored, a subsystem's files are there only once it is installed, so without one its adapter imports the app would not
 * compile or start. Under pattern-stack in package mode the composition has a refusal of its own for runs that need the
 * `integration` system.
 */
function providerSubsystemRejections(ctx: Context, providers: ProviderSet, entities: Parameters<typeof integrationSurfaces>[1]): RunRejection[] {
	const { target } = configOrDefaults(ctx.config);
	if (targetPairRow(target).layers === 'storage') return [];
	if (!rowFor('runtime', RUNTIME_NEEDS_INSTALL, resolveRuntimeMode(ctx.config))) return [];
	const slugs = servingProviders(integrationSurfaces(providers.loaded, entities).bySurface);
	const missing = rowFor('target.wiring', PROVIDER_IMPORTS, targetWiring(target)).filter((name) => !isSubsystemInstalled(ctx, name));
	if (slugs.length === 0 || missing.length === 0) return [];
	const [what, are] = missing.length === 1 ? [`${missing[0]} subsystem`, "isn't"] : [`${missing.join(' and ')} subsystems`, "aren't"];
	const [who, whose] =
		slugs.length === 1
			? [`provider ${slugs[0]} serves a surface`, 'its adapter imports']
			: [`providers ${slugs.join(', ')} serve surfaces`, 'their adapters import'];
	const message = `definitions/providers: ${who}, and the ${what} ${whose} ${are} installed: run ${missing.map((name) => `\`codegen subsystem install ${name}\``).join(' and ')}.`;
	return [{ file: null, message }];
}

/**
 * Every definition file a whole-set step reads — entity YAMLs, junction YAMLs —
 * that fails validation, as a run-level rejection carrying the file and each
 * issue's path and message (#915). One rule: the
 * barrels, relations manifest, scope union and event codegen read these
 * directories whole, and a step that silently skipped a definition would write
 * its output over a set missing it and fail far away, in `tsc`. Shared by
 * `entity new`, `junction new` (through the pre-flight) and `project surface`.
 *
 * `extra` names target files their directory doesn't list: a relationship YAML
 * from elsewhere, or an entity path with no file. They are validated too.
 * `entitiesDir` reads another entities root than the project's.
 */
export function definitionSetRejections(
	ctx: Context,
	extra: { entities?: string[]; entitiesDir?: string } = {},
): RunRejection[] {
	const layout = projectLayout(ctx.cwd, ctx.config);
	const rejections: RunRejection[] = [];

	const entityFiles = new Set([
		...listEntityYamls(extra.entitiesDir ?? layout.entities, layout.nonEntityDirs),
		...(extra.entities ?? []),
	]);
	for (const file of [...entityFiles].sort()) {
		const result = loadEntityFromYaml(file);
		if (result.success) continue;
		rejections.push({ file, message: result.error, details: result.details });
	}

	for (const issue of loadJunctionSet(junctionsDirFor(ctx.cwd)).issues) {
		rejections.push({ file: issue.file, message: issue.message, details: issue.details });
	}
	rejections.push(...relationshipFileRejections(ctx.cwd));
	return rejections;
}

/** The set's tenancy, asked once a run: the raw definitions it is read from, the project's two names, and `validateTenancy`'s answer. */
interface ProjectTenancy extends TenancyCheck {
	readonly definitions: ReturnType<typeof loadEntitiesFromYaml>['successes'];
	readonly project: TenancyProject;
}

function projectTenancy(ctx: Context): ProjectTenancy {
	const { entities: entitiesDir, nonEntityDirs } = projectLayout(ctx.cwd, ctx.config);
	const definitions = loadEntitiesFromYaml(listEntityYamls(entitiesDir, nonEntityDirs)).successes;
	const project = {
		tenancyColumn: TenancyConfigSchema.parse(ctx.config?.tenancy ?? {}).column,
		tablePrefix: TablesConfigSchema.parse(ctx.config?.tables ?? {}).prefix,
	};
	return { ...validateTenancy(definitions, project), definitions, project };
}

/**
 * What the entities' YAMLs say wrong of each other, over the whole set. The barrels, the relations manifest and the database's
 * keys read the WHOLE directory, so one of these in ANY entity is a run-level rejection (the #666 posture), not one target's.
 */
export function modelRejections(
	ctx: Context,
	entities: ParsedEntity[],
	junctions: ReturnType<typeof loadJunctionSet>['junctions'],
	{ tenant, tenancy, issues: tenancyIssues, definitions, project }: ProjectTenancy,
): { rejections: RunRejection[]; warnings: string[] } {
	const { entities: entitiesDir } = projectLayout(ctx.cwd, ctx.config);
	const { tenancyColumn } = project;
	const issues: readonly AnalysisIssue[] = [
		// RFC-0006 (#875): joined-table inheritance, R1–R10 and M1–M5.
		...validateInheritance(entities, { tenancyColumn, syncMode: projectSyncMode(ctx.config) }),
		// #791, #868: every hop filters on the tenant column, so one that can't be resolved stops the run. So does not knowing which
		// entity is the tenant itself (TEN-2). One that names it without saying whose its rows are is the access step's to warn of.
		...tenancyIssues.filter((issue) => issue.severity === 'error'),
		// ADR-048 / PART-1: a part's owner edge, P1–P8.
		...validateParts(entities, { ...tenancy, definitions: definitions.map((s) => s.definition) }),
		// SYNC-DIFF-1: a field of a synced entity named like a member of the record.
		...validateSyncedNames(entities, { definitions: definitions.map((s) => s.definition), tenancyColumn }),
		// SYNC-DELETE-1: a synced row that a delete at the source really deletes: what can stop it, and whose rows go with it. Warnings.
		...validateSyncDeletes(entities, { ...tenancy, ...project, definitions: definitions.map((s) => s.definition), junctions }),
		// VERSION-1: a version against its owner and everything under it. Its tree is in every repository under it.
		...validateVersions(entities, { junctions, tenancyColumn }),
		// KEY-1: whether a reference can be held to its row's tenant. The unique it needs is on the target's table.
		// While nobody can tell which entity is the tenant, its advice could contradict that question.
		...(tenant.kind === 'refused' ? [] : validateReferences(entities, tenancy)),
		// KEY-1: a row no one tenant owns, whose delete by a way in takes the rows of every tenant.
		...(tenant.kind === 'refused' ? [] : validateSharedDeletes({ ...tenancy, ...project, definitions: definitions.map((s) => s.definition) })),
		// PEOPLE-1: whether what a person is seen through says who belongs where. It asks which entity is the tenant, too.
		...(tenant.kind === 'refused' ? [] : validatePeople(definitions, { ...tenancy, ...project, links: junctions.map((j) => j.name) })),
		// EAV-1: a custom-field value table left open gives away what the owners' and the definitions' YAMLs say is somebody's.
		...validateCustomFields(definitions, project),
		...eavIsRemovedNext(definitions),
		// DDL-1: index names are the database's, not a table's, so two entities anywhere in the set can't share one.
		...validateIndexNames(entities, { tenancyColumn, target: targetPairRow(configOrDefaults(ctx.config).target) }),
	];
	const isWarning = (issue: AnalysisIssue) => issue.severity === 'warning';
	return {
		// The words `entity validate`'s own analysis says them in, so that neither is said twice (CLI-2 §2).
		rejections: issues.filter((issue) => !isWarning(issue)).map((issue) => ({ file: issue.path ?? entitiesDir, message: issue.message })),
		warnings: issues.filter(isWarning).map((issue) => issue.message),
	};
}

/**
 * What stops a command that only reads the model (`project database`): the definitions and the rules between them that
 * `entity new` refuses, without what only rendering needs (events, jobs, providers). Warnings are generation's to say.
 * `patterns`: the project's own pattern files that didn't load, apart, because the YAML may be right all the same.
 */
export async function entitySetRejections(ctx: Context): Promise<{ patterns: RunRejection[]; model: RunRejection[] }> {
	const { entities: entitiesDir, nonEntityDirs } = projectLayout(ctx.cwd, ctx.config);
	if (!fs.existsSync(entitiesDir)) return { patterns: [], model: [] };
	const patterns = patternLoadRejections(await loadAppPatternsForCli(ctx), ctx.cwd);
	const definitions = definitionSetRejections(ctx);
	// The rules between the entities read every definition, and what the patterns add to it.
	if (patterns.length > 0 || definitions.length > 0) return { patterns, model: definitions };
	const { entities } = loadEntities(entitiesDir, { tablePrefix: TablesConfigSchema.parse(ctx.config?.tables ?? {}).prefix, nonEntityDirs });
	return { patterns, model: modelRejections(ctx, entities, loadJunctionSet(junctionsDirFor(ctx.cwd)).junctions, projectTenancy(ctx)).rejections };
}

/**
 * Every check there is on what `entity new` would generate for `targets` (absolute YAML paths), in three groups:
 *
 * 1. the YAML set and what it stands on: the rules below, each over the whole project;
 * 2. the templates' own refusals, asked of the entity prompt for each target that passed (`renderInputRejections`);
 * 3. the whole-set steps' own refusals: each step, on a dry run (`planWholeSet`).
 *
 * The last two read a set the first has passed, so they are asked only when it refuses nothing for the whole run. An
 * entity with an `emits:` or `roles:` error of its own is skipped, and doesn't switch them off. Prints nothing.
 */
export async function preflightEntityTargets(
	ctx: Context,
	targets: string[],
): Promise<EntityPreflight> {
	// Pre-flight. Three checks can reject a target before hygen runs: the
	// schema (per file), the EVT-7 `emits:` cross-check against the merged
	// event registry, and the CAP-2 `roles:` cross-check. The last two are
	// cross-entity — an emitted event or a role's target lives in another
	// YAML — so neither the schema nor the one-entity hygen prompt can run
	// them. Every rejection keeps its per-issue details (the same diagnostics
	// `entity validate` prints) and is reported in every mode (#627):
	// `--continue-on-error` decides whether the run stops, never whether the
	// reason is shown.
	const validated: Array<{ file: string; name: string }> = [];
	const invalid: Array<{ file: string; message: string; details?: string[] }> =
		[];
	// A YAML that fails the schema is a RUN-level rejection (#915), whichever
	// file it is: the barrels, the relations manifest and every other whole-set
	// post-step read the entity directory, so a set that silently lacks an
	// entity would write a manifest and barrels over it and fail far away, in
	// `tsc`, instead of here. The check covers the whole directory — a single
	// target run, or a run that targets a different, valid entity, is no
	// exception — plus any target outside it.
	const setRejections = definitionSetRejections(ctx, { entities: targets });
	for (const file of targets) {
		const result = loadEntityFromYaml(file);
		if (result.success) {
			validated.push({ file, name: result.definition.entity.name });
		}
	}

	const entitiesDirForEmits = projectLayout(ctx.cwd, ctx.config).entities;
	const eventsDirForEmits = projectLayout(ctx.cwd, ctx.config).eventsDir;
	const tablePrefix = TablesConfigSchema.parse(ctx.config?.tables ?? {}).prefix;
	const allEntitiesForEmits = loadEntities(entitiesDirForEmits, {
		tablePrefix,
		nonEntityDirs: projectLayout(ctx.cwd, ctx.config).nonEntityDirs,
	}).entities;

	// A child imports its base's table, and a `match:` target's table carries the unique
	// every referrer's composite FK points at, so rendering one alone renders its counterpart too (as
	// `junction new` re-renders a junction's parents): a stale base or target is brought current, and a
	// counterpart that is missing or fails below stops the child. They join `validated` HERE, before the
	// `emits:` and `roles:` checks below read it: a counterpart those checks reject must stop the run before
	// hygen writes the child, not crash hygen on the base after the child is written. `allEntitiesForEmits`
	// holds only entities that already parsed, so a counterpart is valid by construction.
	const alreadyValidated = new Set(validated.map((v) => v.name));
	// TEN-2: the tenant's own entity is asked for first, because a render of one that names it renders it too.
	const tenancy = projectTenancy(ctx);
	for (const name of inheritanceCounterparts(allEntitiesForEmits, alreadyValidated, tenancy.tenancy)) {
		const counterpart = allEntitiesForEmits.find((e) => e.name === name);
		if (counterpart === undefined) continue;
		validated.push({ file: counterpart.sourcePath, name });
	}
	const validatedNames = new Set(validated.map((v) => v.name));
	const emitsTargetEntities = allEntitiesForEmits.filter((e) =>
		validatedNames.has(e.name),
	);
	const mergedEventsForEmits = collectMergedEvents({
		// Invalid entity files are already in `setRejections`; skipped here, reported once.
		skipInvalid: true,
		entitiesDir: entitiesDirForEmits,
		nonEntityDirs: projectLayout(ctx.cwd, ctx.config).nonEntityDirs,
		eventsDir: eventsDirForEmits,
	});
	const emitsIssues: AnalysisIssue[] = validateEntityEmits(
		emitsTargetEntities,
		mergedEventsForEmits.events,
	);
	const emitsErrors = emitsIssues.filter((i) => i.severity === 'error');
	const emitsWarnings = emitsIssues.filter(
		(i) => i.severity === 'warning',
	);

	// Run-level rejections (JOBS-2): an input every entity's output depends
	// on, so it is not one target's problem and `--continue-on-error` does not
	// apply — the run stops before hygen whatever the flag says.
	const runRejections: RunRejection[] = [...setRejections];
	// An event YAML that does not load (or an entity's `events:` that does not
	// desugar): the event registry every publisher and trigger reads lacks it.
	runRejections.push(...issueRejections(mergedEventsForEmits.issues));

	// App patterns must be in THIS process's registry before the roles
	// pre-flight: a role's target qualifies by declaring an `Actor`
	// capability, which an app may define (and must, until the library ships
	// one). The hygen subprocess loads them for itself; this is the CLI's copy.
	// A file the loader could not register leaves a partial pattern set: the
	// orchestration step would rewrite its root barrel without that module,
	// and a role or `patterns:` entry naming it would resolve against the
	// wrong registry (#664, from the #660 audit).
	runRejections.push(...patternLoadRejections(await loadAppPatternsForCli(ctx), ctx.cwd));
	// #903: a `queries:` entry no finder can carry. Before the class graph, whose refusal of the two use cases that two
	// queries of one name would make names neither of them.
	runRejections.push(...finderRejections(ctx, entitiesDirForEmits));
	// PW-1: the whole set's class graph has no cycle (needs the app patterns, which shape each surface).
	if (runRejections.length === 0) {
		runRejections.push(
			...classGraphRejections(ctx.cwd, ctx.config as RelationsConfigInput | null | undefined, entitiesDirForEmits),
		);
	}

	// Job definitions (RFC-0005 #7) — loaded ONCE, here, so their derived
	// artifacts feed the event + bridge codegen in the SAME pass: each
	// `schedule` arm desugars to a job-private scheduled event merged into the
	// event registry, and every trigger becomes a declarative bridge mapping.
	// The handler files themselves are emitted later (post-assembly). Opt-in:
	// no `definitions/jobs/` ⇒ empty. An invalid job YAML is a run-level
	// rejection (#664): its handler base, scheduled events and bridge triggers
	// feed registries every entity imports, and a previously emitted
	// `<type>.job.generated.ts` would outlive its dropped registrations.
	const { jobsDir, jobHandlers } = projectLayout(ctx.cwd, ctx.config);
	const jobLoad = loadJobs(jobsDir);
	runRejections.push(...jobLoadRejections(jobLoad.issues, jobHandlers));
	// A job's handler base imports the integration subsystem (every arm's
	// `read:` block is a `DetectionConfig`); a project that has not installed it
	// gets a refusal naming the job, the arm and the install command, not a
	// TS2307 in the emitted file (#745).
	runRejections.push(
		...jobSubsystemRejections(
			jobLoad.jobs,
			new Set((await resolveInstalledSubsystems(ctx)).map((s) => s.name)),
			jobsDir,
		),
	);

	// Provider definitions (RFC-0001, Track D) — loaded and cross-validated
	// ONCE, here; the post-step emits from this set. A blocking issue (a YAML
	// that does not load, an unknown surface, a duplicate slug, an
	// unresolvable auth / client import) is a run-level rejection (#666): a
	// provider's module is imported by its surface's adapters module, its
	// change sources feed the surface registry, and its assembly modules are
	// imported by every integrated entity's integration wiring — skipping it
	// would regenerate the entities beside a stale integration layer. The
	// D1 import pre-flight resolves `@app/…#Export` against the consumer
	// tsconfig; with no tsconfig it is skipped (slug / surface checks still run).
	const { providers: providersDir, nonEntityDirs } = projectLayout(ctx.cwd, ctx.config);
	const tsAliases = resolveTsconfigAliases(ctx.cwd);
	const surfaceEntities = loadEntitiesFromYaml(listEntityYamls(entitiesDirForEmits, nonEntityDirs)).successes.map(
		(s) => s.definition,
	);
	const providerSet = loadProviderSet({
		providersDir,
		entitySurfaces: collectEntitySurfaces(surfaceEntities),
		sourceRoot: tsAliases?.sourceRoot,
		aliases: tsAliases?.aliases,
		skipImportCheck: tsAliases === null,
	});
	runRejections.push(...issueRejections(providerSet.issues));
	runRejections.push(...providerSubsystemRejections(ctx, providerSet, surfaceEntities));

	// The junction set (JUNC-0, #678) — loaded ONCE, here. Every junction is
	// mirrored onto both parents' service + module, which their own templates
	// render from the junction YAMLs, so a junction is an input to two
	// entities' output: a junction file that fails the schema, or names an
	// entity with no YAML, is a run-level rejection (the #666 posture) — never
	// skipped, which would silently drop its fan-out.
	const junctionSet = loadJunctionSet(junctionsDirFor(ctx.cwd));
	// A junction file that fails to load is already in `setRejections`; only the
	// cross-entity issues are new here.
	const reportedFiles = new Set(setRejections.map((r) => r.file));
	runRejections.push(
		...junctionSetIssues(junctionSet, new Set(allEntitiesForEmits.map((e) => e.name))).filter(
			(i) => !reportedFiles.has(i.file),
		),
	);

	const model = modelRejections(ctx, allEntitiesForEmits, junctionSet.junctions, tenancy);
	runRejections.push(...model.rejections);
	const modelWarnings = [...model.warnings];

	// TABLE-0: one SQL table, one owning definition — entities and junctions
	// share the database's namespace. `table:` / prefixes let two
	// definitions meet on a table without sharing a plural, which no other
	// check sees; emitting both would be two `pgTable('…')` over one table.
	// An installed subsystem's tables are in the same schema (SCHEMA-1), so an entity can't take one either.
	const tableCollisions = sqlTableCollisions([
		...definedTableOwners(allEntitiesForEmits, junctionSet.junctions, tablePrefix),
		...subsystemTableOwners(subsystemsWithTables(ctx)),
	]);
	for (const c of tableCollisions) {
		runRejections.push({
			file: c.owners[0]!.file,
			message: sqlTableCollisionMessage(c),
			details: c.owners.map((o) => `${o.owner}: ${o.file ?? 'installed'}`),
		});
	}

	// J-1: under pattern-stack wiring, a bridge whose triggers would never start a run.
	if (isPatternStackWiring(configOrDefaults(ctx.config).target) && isSubsystemInstalled(ctx, 'bridge')) {
		const problem = bridgePrerequisite(ctx);
		if (problem) {
			runRejections.push({ file: null, message: `target.wiring is pattern-stack and the bridge subsystem is installed, but ${problem}` });
		}
	}

	// PART-3: a link against its two ends, and UNIQUE-1: whose each unique is. Both read scopes, so this needs a set that
	// passed every check above.
	if (runRejections.length === 0) {
		const issues = [...validateLinks(allEntitiesForEmits, tenancy.project), ...validateUniques(allEntitiesForEmits, tenancy.project)];
		runRejections.push(...issueRejections(issues));
		modelWarnings.push(...issues.filter((issue) => issue.severity === 'warning').map((issue) => issue.message));
	}
	// SYNC-1: an entity that syncs and cannot have a feed (`user_tracking`, `api: false`, a database Electric cannot
	// follow) would leave a browser collection that never loads, so the run stops before anything is written. Its feed
	// follows its base's or owner's scope, so this needs a set that passed every check above too.
	if (runRejections.length === 0) {
		const sourceOf = new Map(allEntitiesForEmits.map((e) => [e.name, e.sourcePath]));
		runRejections.push(...(await syncRejections(ctx, (entity) => sourceOf.get(entity) ?? null)));
		// ADR-051: `expose:` naming a way in this project does not generate, and an entity a read would show where it is hidden.
		runRejections.push(...exposureRejections(ctx, (entity) => sourceOf.get(entity) ?? null));
	}

	// Reuses the entity set the emits pre-flight already loaded. A bad role is
	// a generation-time error (the ADR-041 §4 posture).
	const roleErrors = validateRolesForGeneration({
		targets: emitsTargetEntities,
		entities: allEntitiesForEmits,
		junctions: junctionSet.junctions,
	});

	// An entity with an `emits:` or `roles:` error is not generated: the
	// hygen prompt assumes both blocks are valid.
	const rejectedNames = new Set<string>();
	for (let i = validated.length - 1; i >= 0; i--) {
		const v = validated[i]!;
		const ownEmits = emitsErrors.filter((e) => e.entity === v.name);
		const ownRoles = roleErrors.filter((e) => e.entity === v.name);
		if (ownEmits.length === 0 && ownRoles.length === 0) continue;
		const blocks = [
			...(ownEmits.length > 0 ? ['emits:'] : []),
			...(ownRoles.length > 0 ? ['roles:'] : []),
		];
		invalid.push({
			file: v.file,
			message: `${blocks.join(' and ')} validation failed`,
			details: [...ownEmits, ...ownRoles].map((e) => e.message),
		});
		validated.splice(i, 1);
		rejectedNames.add(v.name);
	}

	// An entity whose counterpart was rejected is rejected with it, and so is whatever depends on THAT one: one's files
	// print what the other's YAML says (a child's its base's, a follower's the scope it follows), so rendering it beside a
	// rejected counterpart is the half run this pre-flight exists to prevent (`--continue-on-error` keeps independent
	// entities going, not dependent ones). Repeated to a fixpoint — a chain is longer than one hop.
	for (let changed = true; changed; ) {
		changed = false;
		for (let i = validated.length - 1; i >= 0; i--) {
			const v = validated[i]!;
			const blockers = inheritanceCounterparts(allEntitiesForEmits, new Set([v.name]), tenancy.tenancy).filter((c) => rejectedNames.has(c));
			if (blockers.length === 0) continue;
			const named = blockers.map((b) => `'${b}'`).join(', ');
			invalid.push({
				file: v.file,
				message: `${named} failed validation, and is rendered with it`,
				details: [`The files of '${v.name}' and of ${named} print each other's YAML, so it is not generated until that validates.`],
			});
			validated.splice(i, 1);
			rejectedNames.add(v.name);
			changed = true;
		}
	}

	// The other two groups: the code that would refuse, asked before anything is written.
	const input = wholeSetInput(ctx, { jobs: jobLoad.jobs, providers: providerSet, aliases: tsAliases?.aliases ?? {} });
	let plan: WholeSetResults | null = null;
	if (runRejections.length === 0) {
		runRejections.push(...renderInputRejections(ctx, validated.map((v) => v.file)));
		const planned = await planWholeSet(input);
		plan = planned.plan;
		// One fault can stop a template and several steps with the same words: it is said once, with the file when one knows it.
		const said = new Set(runRejections.map((r) => r.message));
		for (const refusal of planned.refusals) {
			const rejection = stepRejection(refusal);
			if (said.has(rejection.message)) continue;
			said.add(rejection.message);
			runRejections.push(rejection);
		}
	}
	// SCOPE-1: the app's own database file must wrap its client. Last, since nothing above depends on it.
	runRejections.push(...scopedClientRejections(ctx));
	// BCAST-1: the app's own broadcast gateway must ask who may join.
	runRejections.push(...broadcastGatewayRejections(ctx));
	// And no generated controller this run leaves alone may answer without a sign-in. A target with an error of its own is reported already.
	runRejections.push(
		...openControllerRejections(ctx, {
			entities: allEntitiesForEmits,
			written: new Set(validated.map((v) => v.name)),
			refused: invalid.map((i) => i.file),
		}),
	);

	return { validated, invalid, runRejections, modelWarnings, emitsErrors, emitsWarnings, input, plan: runRejections.length === 0 ? plan : null };
}

/** What an entity's `queries:` says that would be lost (`finderIssues`). Tables and nothing else have no finder. */
function finderRejections(ctx: Context, entitiesDir: string): RunRejection[] {
	if (targetPairRow(configOrDefaults(ctx.config).target).layers === 'storage') return [];
	const { successes } = loadEntitiesFromYaml(listEntityYamls(entitiesDir, projectLayout(ctx.cwd, ctx.config).nonEntityDirs));
	return successes.flatMap(({ definition, filePath }) =>
		finderIssues(definition).map(({ message, instead }): RunRejection => ({ file: filePath, message, details: [...instead] })),
	);
}

/**
 * A whole-set step's refusal. On a dry run nothing was to be written, so what `generating` adds (the output it could not
 * regenerate) is left out of a refusal codegen words itself: that names what is at fault. Any other error (a folder where
 * a file goes, a bug in a step) says nothing about where, so it keeps the file and `generating`'s words.
 */
function stepRejection(err: Error): RunRejection {
	if (!(err instanceof GeneratedFileError)) return textRejection(null, err.message);
	if (!(err.cause instanceof Error) || isForeignError(err.cause)) return textRejection(err.file, err.message);
	return refusalRejection(err.cause);
}

/** An access refusal's text has lines to paste, each at the column it goes at, so it is said as written and not as a list of details. */
const refusalRejection = (err: Error): RunRejection =>
	err instanceof AccessIssuesError && err.fix ? { file: null, message: err.message, fix: err.fix } : textRejection(null, err.message);

/** The `emits:` warnings, as `entity new` and `junction new` print them. */
export function printEmitsWarnings(warnings: readonly AnalysisIssue[]): void {
	for (const w of warnings) printWarning(w.message);
	const missing = warnings.filter((w) => w.type === 'no_emits').length;
	if (missing > 0) printInfo(`${missing} entities missing emits:`);
}

/**
 * Render each validated target through hygen (`entity new`). Stops at the first
 * failure unless `continueOnError`.
 */
export function renderEntityTargets(
	ctx: Context,
	validated: EntityTarget[],
	opts: { continueOnError: boolean },
): { succeeded: string[]; failed: RejectionEntry[] } {
	const succeeded: string[] = [];
	const failed: RejectionEntry[] = [];
	for (const v of validated) {
		if (!isJsonMode()) {
			printInfo(`generating ${v.name}`);
		}
		const res = invokeEntityNew(v.file, ctx.cwd, ctx.configPath);
		if (res.ok) {
			succeeded.push(v.name);
			if (!isJsonMode()) printSuccess(`${v.name}`);
		} else {
			failed.push({
				name: v.name,
				file: v.file,
				message: res.stderr ?? 'Hygen invocation failed',
				details: [],
			});
			if (!isJsonMode()) printError(`${v.name} — ${res.stderr ?? 'failed'}`);
			if (!opts.continueOnError) break;
		}
	}
	return { succeeded, failed };
}
