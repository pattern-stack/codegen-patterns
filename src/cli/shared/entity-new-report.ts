/**
 * What `entity new` says about its whole-set steps (`whole-set-steps.ts`): the part of the `--json` payload and the text
 * lines that depend on the kind of target, one row per kind. The part every run shares (the entities, what was
 * rejected) is the command's.
 *
 * `planned` reports the pre-flight's own dry run and `done` the real one: the same results, from the same steps.
 */
import path from 'node:path';

import { APP_CONFIG_FILE } from './app-config-generator.js';
import { otherWiringScaffolds } from '../../emitters/composition/stale-files.js';
import { integrationsRoot } from '../../config/integration-layout.js';
import { configOrDefaults } from '../../config/project-config.js';
import { rowFor } from '../../utils/keyed-row.js';
import { icons } from '../ui/icons.js';
import { printInfo, printWarning } from '../ui/output.js';
import { theme } from '../ui/theme.js';
import type { Context } from './context.js';
import { printCompositionRemoved, printPatternStackComposition } from './pattern-stack-composition.js';
import { accessStepReport, printAccessStep } from './project-access.js';
import { printDatabaseStep } from './project-database.js';
import { projectLayout } from './project-layout.js';
import { printRemoved } from './removed-files.js';
import { printSyncStep } from './project-sync.js';
import type { StepResults, WHOLE_SET_STEPS, WholeSetResults, WholeSetTarget } from './whole-set-steps.js';

type ResultsOf<T extends WholeSetTarget> = StepResults<(typeof WHOLE_SET_STEPS)[T]>;
type Payload = Record<string, unknown>;

interface PhaseReport<R> {
	json(ctx: Context, results: R): Payload;
	text(ctx: Context, results: R): void;
}

interface TargetReport<R> {
	planned: PhaseReport<R>;
	done: PhaseReport<R>;
}

const shown = (ctx: Context, file: string) => path.relative(ctx.cwd, file);
const arrow = (file: string) => console.log(`  ${theme.muted(icons.arrow)} ${file}`);

/** The steps every target but a storage-only one has, and what the barrels write beside the schema, as their payload keys. */
const wholeSetKeys = (r: Pick<ResultsOf<'nest'>, 'barrels' | 'access' | 'openapiGroups' | 'sync'>): Payload => ({
	database: r.barrels.database,
	access: accessStepReport(r.access),
	openapiGroups: r.openapiGroups.file,
	sync: r.sync.report,
});

// ---------------------------------------------------------------------------
// A storage-only target (TGT-2b)
// ---------------------------------------------------------------------------

const storageNote = (ctx: Context) =>
	`target ${configOrDefaults(ctx.config).target.database}: storage layer only — the schema barrel; skipped the modules barrel, relations ` +
	'manifest, subsystem barrels, event / bridge / jobs codegen, orchestration, frontend and integrations ' +
	'(they come with wiring: pattern-stack, G7).';

const storageJson: PhaseReport<ResultsOf<'storage'>>['json'] = (_ctx, r) => ({
	storageOnly: true,
	barrels: { modules: null, schema: r.barrels.schemaBarrel, schemaFiles: r.barrels.schemaFiles, entityCount: r.barrels.entityCount },
	database: r.barrels.database,
	sync: r.sync.report,
});

const storage: TargetReport<ResultsOf<'storage'>> = {
	planned: {
		json: storageJson,
		text(ctx, r) {
			printDatabaseStep(ctx, r.barrels.database, { dryRun: true });
			printSyncStep(ctx, r.sync, { dryRun: true });
			printInfo(`[dry run] ${storageNote(ctx)}`);
		},
	},
	done: {
		json: storageJson,
		text(ctx, r) {
			printDatabaseStep(ctx, r.barrels.database);
			printSyncStep(ctx, r.sync);
			console.log('');
			printInfo(`${storageNote(ctx)} Wrote ${shown(ctx, r.barrels.schemaBarrel)}.`);
		},
	},
};

// ---------------------------------------------------------------------------
// Pattern-stack wiring (PW-3)
// ---------------------------------------------------------------------------

/** The files a pattern-stack run writes, in the groups a dry run reports. */
function patternStackFiles(ctx: Context, r: ResultsOf<'pattern-stack'>) {
	const generated = projectLayout(ctx.cwd, ctx.config).generated;
	return {
		composition: [
			...r.composition.files.map((f) => f.path),
			// SET-1, CFG-1: from the same settings and config as the composition's own.
			...(r.composition.envExample === null ? [] : [r.composition.envExample]),
			path.resolve(generated, APP_CONFIG_FILE),
		],
		events: r.events?.files.map((f) => f.outputPath) ?? [],
		integrations: r.integrations === null ? [] : [...r.integrations.written, ...r.integrations.scaffoldsWritten],
		jobs: [
			...(r.jobs === null ? [] : [...r.jobs.basesWritten, ...r.jobs.scaffoldsWritten]),
			...(r.bridge?.files.map((f) => f.outputPath) ?? []),
		],
	};
}

const patternStack: TargetReport<ResultsOf<'pattern-stack'>> = {
	planned: {
		json: (ctx, r) => ({
			wiring: 'pattern-stack',
			barrels: { modules: null, schema: r.barrels.schemaBarrel, schemaFiles: r.barrels.schemaFiles, entityCount: r.barrels.entityCount },
			...patternStackFiles(ctx, r),
			frontend: frontendJson(r.frontend),
			removed: r.composition.removed,
			...wholeSetKeys(r),
		}),
		text(ctx, r) {
			printAccessStep(ctx, r.access, { dryRun: true });
			printSyncStep(ctx, r.sync, { dryRun: true });
			for (const f of r.barrels.schemaFiles) printInfo(`[dry run] schema: ${shown(ctx, f)}`);
			printDatabaseStep(ctx, r.barrels.database, { dryRun: true });
			for (const [group, files] of Object.entries(patternStackFiles(ctx, r))) {
				for (const f of files) printInfo(`[dry run] ${group}: ${shown(ctx, f)}`);
			}
			printCompositionRemoved(ctx, r.composition, { dryRun: true });
			if (r.frontend?.skip === undefined && r.frontend) printInfo(`frontend (${r.frontend.written.length} files) → ${r.frontend.outDir}`);
		},
	},
	done: {
		json: (ctx, { integrations, composition, ...r }) => ({
			wiring: 'pattern-stack',
			composition: composition.files.map((f) => f.path),
			integrations: integrations
				? {
						systems: integrations.plan.systems.map((s) => s.name),
						runs: integrations.plan.runs.map((run) => `${run.surface}.${run.entity}.${run.provider}`),
						written: integrations.written,
						scaffoldsWritten: integrations.scaffoldsWritten,
						scaffoldsSkipped: integrations.scaffoldsSkipped,
						skippedSurfaces: integrations.plan.skippedSurfaces,
						skippedAssemblies: integrations.plan.skippedAssemblies,
						otherWiringScaffolds: patternStackOtherScaffolds(ctx),
					}
				: null,
			removed: composition.removed,
			behind: composition.behind,
			needs: composition.needs,
			undescribed: composition.undescribed,
			frontend: frontendJson(r.frontend),
			...wholeSetKeys(r),
		}),
		text(ctx, r) {
			printDatabaseStep(ctx, r.barrels.database);
			printSyncStep(ctx, r.sync);
			for (const warning of r.relations.warnings) printWarning(`relations: ${warning}`);
			printAccessStep(ctx, r.access);
			console.log('');
			printPatternStackComposition(ctx, r.composition);
			printFrontend(ctx, r.frontend);
			if (r.events) printInfo(`events: ${shown(ctx, r.events.outputDir)} (the typed bus, the registry), the events system`);
			if (r.integrations) {
				const { plan, written, scaffoldsWritten, scaffoldsSkipped } = r.integrations;
				printInfo(
					`integrations: ${plan.systems.length} system(s) (${plan.systems.map((s) => s.name).join(', ')}), ` +
						`${plan.runs.length} run(s) in the integrations module, ${written.length} @generated + ` +
						`${scaffoldsWritten.length} scaffold(s) → ${shown(ctx, plan.root)}`,
				);
				for (const f of scaffoldsSkipped) printInfo(`skipped scaffold ${shown(ctx, f)} (author-owned)`);
				for (const s of plan.skippedSurfaces) printWarning(`integrations: ${s.reason} (provider ${s.provider})`);
				for (const s of plan.skippedAssemblies) printWarning(`integrations: ${s.reason}`);
			}
			for (const f of patternStackOtherScaffolds(ctx)) {
				printWarning(
					`integrations: ${shown(ctx, f)} is a Nest adapter scaffold (author-owned, so not rewritten): ` +
						`port it to a plain class, or delete it to have the pattern-stack one written`,
				);
			}
			printInfo('wiring: pattern-stack — skipped what only a Nest app gets: the subsystem barrel, the orchestration modules, the semantic model.');
		},
	},
};

const patternStackOtherScaffolds = (ctx: Context) =>
	otherWiringScaffolds('pattern-stack', integrationsRoot(projectLayout(ctx.cwd, ctx.config)));

// ---------------------------------------------------------------------------
// Nest
// ---------------------------------------------------------------------------

/** What a Nest run deletes: pattern-stack's files after a switch, and the registry of a bridge that was uninstalled. */
const nestRemoved = (r: ResultsOf<'nest'>) => ({
	'wiring: pattern-stack output': r.otherWiring.removed,
	'the bridge subsystem is not installed': r.bridge?.removed ?? [],
});
const nestRemovedFiles = (r: ResultsOf<'nest'>): string[] => Object.values(nestRemoved(r)).flat();

const nest: TargetReport<ResultsOf<'nest'>> = {
	planned: {
		json: (_ctx, r) => ({
			barrels: {
				modules: r.barrels.modulesBarrel,
				schema: r.barrels.schemaBarrel,
				schemaFiles: r.barrels.schemaFiles,
				entityCount: r.barrels.entityCount,
				modulesContent: r.barrels.modulesContent,
				schemaContent: r.barrels.schemaContent,
				entitiesSchemaContent: r.barrels.entitiesSchemaContent,
			},
			relations: {
				file: r.relations.file,
				apiIncludesFile: r.relations.includesFile,
				warnings: r.relations.warnings,
			},
			...wholeSetKeys(r),
			eventCodegen: r.events && {
				outputDir: r.events.outputDir,
				eventCount: r.events.eventCount,
				files: r.events.files.map((f) => ({ name: f.name, outputPath: f.outputPath, content: f.content })),
			},
			bridgeRegistry: r.bridge && {
				outputDir: r.bridge.outputDir,
				triggerCount: r.bridge.triggerCount,
				eventTypeCount: r.bridge.eventTypeCount,
				files: r.bridge.files.map((f) => ({ name: f.name, outputPath: f.outputPath, content: f.content })),
			},
			orchestration: {
				outputRoot: r.orchestration.outputRoot,
				patterns: r.orchestration.patterns.map((p) => ({ name: p.patternName, slug: p.slug, outputDir: p.outputDir })),
				files: r.orchestration.files.map((f) => ({ name: f.name, outputPath: f.outputPath, relativePath: f.relativePath })),
			},
			frontend: frontendJson(r.frontend),
			removed: nestRemovedFiles(r),
		}),
		text(ctx, r) {
			printAccessStep(ctx, r.access, { dryRun: true });
			printSyncStep(ctx, r.sync, { dryRun: true });
			for (const [why, files] of Object.entries(nestRemoved(r))) printRemoved(ctx, why, files, { dryRun: true });
			console.log('');
			printInfo(`Barrels (${r.barrels.entityCount} entities):`);
			arrow(r.barrels.modulesBarrel);
			r.barrels.schemaFiles.forEach(arrow);
			printDatabaseStep(ctx, r.barrels.database, { dryRun: true });
			if (r.semantic && 'failed' in r.semantic) printWarning(`semantic model emission failed — ${r.semantic.failed}`);
			else if (r.semantic) {
				printInfo(
					r.semantic.skip !== undefined
						? `semantic model: skipped — ${r.semantic.skip}`
						: `semantic model (${Object.keys(r.semantic.result.contents).length} files): ${r.semantic.result.outDir}`,
				);
			}
			printInfo(`relations manifest: ${r.relations.file}`);
			printInfo(`api include allowlist: ${r.relations.includesFile}`);
			for (const warning of r.relations.warnings) printWarning(`relations: ${warning}`);
			if (r.events) printInfo(`event codegen (${r.events.eventCount} events) → ${r.events.outputDir}`);
			if (r.frontend?.skip === undefined && r.frontend) printInfo(`frontend (${r.frontend.written.length} files) → ${r.frontend.outDir}`);
		},
	},
	done: {
		json: (_ctx, r) => ({
			barrels: { modules: r.barrels.modulesBarrel, schema: r.barrels.schemaBarrel, entityCount: r.barrels.entityCount },
			eventCodegen: r.events && {
				outputDir: r.events.outputDir,
				eventCount: r.events.eventCount,
				written: r.events.written,
				files: r.events.files.map((f) => ({ name: f.name, outputPath: f.outputPath })),
			},
			bridgeRegistry: r.bridge && {
				outputDir: r.bridge.outputDir,
				triggerCount: r.bridge.triggerCount,
				eventTypeCount: r.bridge.eventTypeCount,
				written: r.bridge.written,
			},
			orchestration: {
				outputRoot: r.orchestration.outputRoot,
				written: r.orchestration.written,
				patterns: r.orchestration.patterns.map((p) => ({ name: p.patternName, slug: p.slug })),
				files: r.orchestration.files.map((f) => ({ name: f.name, relativePath: f.relativePath })),
			},
			frontend: frontendJson(r.frontend),
			removed: nestRemovedFiles(r),
			...wholeSetKeys(r),
		}),
		text(ctx, r) {
			printDatabaseStep(ctx, r.barrels.database);
			printSyncStep(ctx, r.sync);
			for (const warning of r.relations.warnings) printWarning(`relations: ${warning}`);
			printAccessStep(ctx, r.access);
			for (const [why, files] of Object.entries(nestRemoved(r))) printRemoved(ctx, why, files);
			for (const f of r.otherWiring.scaffolds) {
				printWarning(
					`integrations: ${shown(ctx, f)} is a pattern-stack scaffold (author-owned, so not rewritten): ` +
						`port it to Nest, or delete it to have the Nest one written`,
				);
			}
			if (r.bridge?.skipped) printInfo('bridge subsystem not installed — skipping bridge registry codegen');
			printFrontend(ctx, r.frontend);
			printSemantic(ctx, r.semantic);
			if (!r.providers.skipped) {
				printInfo(`provider modules regenerated (${r.providers.written.length}) → ${path.join(projectLayout(ctx.cwd, ctx.config).backendSrc, 'integrations/providers')}`);
			}
			printAdapters(ctx, r.adapters);
			if (r.jobs) {
				printInfo(
					`jobs: emitted ${r.jobs.basesWritten.length} handler base(s); ` +
						`${r.jobs.scaffoldsWritten.length} scaffold(s) written, ` +
						`${r.jobs.scaffoldsSkipped.length} kept`,
				);
			}
			console.log('');
			printInfo(
				`barrels regenerated (${r.barrels.entityCount} entities) → ${shown(ctx, r.barrels.modulesBarrel)}, ${shown(ctx, r.barrels.schemaBarrel)}`,
			);
			if (r.events) printInfo(`event codegen regenerated (${r.events.eventCount} events) → ${shown(ctx, r.events.outputDir)}`);
			if (r.orchestration.patterns.length > 0) {
				printInfo(
					`orchestration regenerated (${r.orchestration.patterns.length} patterns, ${r.orchestration.files.length} files) → ${shown(ctx, r.orchestration.outputRoot)}`,
				);
			}
			printInfo(`relations manifest regenerated → ${shown(ctx, r.relations.file)}`);
		},
	},
};

const frontendJson = (frontend: ResultsOf<'nest'>['frontend']): Payload | null =>
	frontend === null || frontend.skip !== undefined
		? null
		: {
				outDir: frontend.outDir,
				written: frontend.written,
				fileCount: frontend.written.length,
				// The graph's drops, as the text output prints them.
				warnings: frontend.graph?.warnings ?? [],
				needs: frontend.needs,
			};

function printFrontend(ctx: Context, frontend: ResultsOf<'nest'>['frontend']): void {
	if (frontend === null) return;
	if (frontend.skip !== undefined) {
		printInfo(`frontend emission skipped — ${frontend.skip}`);
		return;
	}
	printInfo(`frontend emitted (${frontend.written.length} files) → ${shown(ctx, frontend.outDir)}`);
	for (const need of frontend.needs) printWarning(need);
	// The graph's drops and deferrals are printed, never swallowed: a relation that is declared but not navigable on the
	// client is something the author has to be able to see (charter I9).
	for (const warning of frontend.graph?.warnings ?? []) printWarning(`frontend graph: ${warning}`);
	for (const deferral of frontend.graph?.deferred ?? []) {
		printInfo(`frontend graph: no accessors for '${deferral.entity}' — ${deferral.reason}`);
	}
}

function printSemantic(ctx: Context, semantic: ResultsOf<'nest'>['semantic']): void {
	if (semantic === null) return;
	if ('failed' in semantic) printWarning(`semantic model emission failed — ${semantic.failed}`);
	else if (semantic.skip !== undefined) printInfo(`semantic model skipped — ${semantic.skip}`);
	else {
		for (const warning of semantic.result.warnings) printWarning(`semantic: ${warning}`);
		printInfo(`semantic model regenerated (${semantic.result.written.length} files) → ${shown(ctx, semantic.result.outDir)}`);
	}
}

function printAdapters(ctx: Context, adapters: ResultsOf<'nest'>['adapters']): void {
	if (adapters === null) return;
	if (adapters.written.length || adapters.scaffoldsWritten.length) {
		printInfo(
			`adapter codegen: ${adapters.scaffoldsWritten.length} scaffold(s) + ${adapters.written.length} @generated → ${integrationsRoot(projectLayout(ctx.cwd, ctx.config))}`,
		);
	}
	if (adapters.assembliesWritten.length || adapters.tokensWritten.length) {
		printInfo(
			`integration assembly codegen: ${adapters.assembliesWritten.length} module(s) + ${adapters.tokensWritten.length} tokens file(s) + ${adapters.integrationAggregatorsWritten.length} aggregator(s)`,
		);
	}
	if (adapters.changeEmittersWritten.length) {
		printInfo(`integration change-emitters (emit_changes): ${adapters.changeEmittersWritten.length} emitter(s)`);
	}
	for (const s of adapters.scaffoldsSkipped) printInfo(`skipped scaffold ${s} (author-owned)`);
	for (const s of adapters.skippedSurfaces) printWarning(`adapter codegen: ${s.reason} (provider ${s.provider})`);
	for (const s of adapters.skippedAssemblies) printWarning(`integration assembly: ${s.reason}`);
}

// ---------------------------------------------------------------------------
// By target
// ---------------------------------------------------------------------------

const REPORTS: { [T in WholeSetTarget]: TargetReport<ResultsOf<T>> } = { storage, nest, 'pattern-stack': patternStack };

/** One phase's report of a run's results: the payload's part, and its lines. */
export function wholeSetReport(ctx: Context, phase: 'planned' | 'done', { target, results }: WholeSetResults) {
	// `REPORTS` ties each row to its own target's results, and so does `WholeSetResults`; a lookup by a union of targets
	// can't carry that, so it is said here once.
	const rows = REPORTS as unknown as Readonly<Record<WholeSetTarget, TargetReport<typeof results>>>;
	const report = rowFor('target', rows, target)[phase];
	return { json: () => report.json(ctx, results), text: () => report.text(ctx, results) };
}
