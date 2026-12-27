/**
 * Junction noun — codegen junction new / junction list
 *
 * Generates code for first-class junction definitions (explicit M:N tables
 * with role + temporal + sourcing metadata). Mirrors the relationship noun
 * but delegates to the junction template set.
 *
 * Three divergences from the relationship noun (per spec section "CLI noun"):
 *   1. Loader: loadJunctionFromYaml (not loadRelationshipFromYaml)
 *   2. Filter: detectYamlType() === 'junction' (not 'relationship')
 *   3. Hygen:  invokeJunctionNew() calling generator: 'junction'
 *   4. Dir:    junctions/ (not relationships/)
 */

import { patternStackRelationshipYamlsRefusal, storageOnlyRefusal } from '../shared/storage-only.js';
import { planPatternStackComposition, printPatternStackComposition, writePatternStackComposition } from '../shared/pattern-stack-composition.js';
import { isPatternStackWiring } from '../../targets/apps.js';
import { configOrDefaults } from '../../config/project-config.js';
import fs from 'node:fs';
import path from 'node:path';
import { Command, Option } from 'clipanion';
import type { CommandClass } from 'clipanion';

import { loadEntityFromYaml, loadJunctionFromYaml } from '../../utils/yaml-loader.js';
import { deriveJunctionName, hasIdentityRole } from '../../schema/junction-definition.schema.js';

import { loadContext, type Context } from '../shared/context.js';
import { invokeJunctionNew } from '../shared/hygen.js';
import { checkGitSafety } from '../shared/git-safety.js';
import {
	regenerateBarrels,
	listJunctionYamls,
} from '../shared/barrel-generator.js';
import { projectLayout } from '../shared/project-layout.js';

import { theme } from '../ui/theme.js';
import { icons } from '../ui/icons.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { regenerateRelationsManifest } from '../shared/relations-generator.js';
import { runAccessPostStep } from '../shared/project-access.js';
import { scopedClientPreflight } from '../shared/database-file.js';
import { withDrizzleConfigWarning } from '../shared/drizzle-config.js';
import { runSyncPostStep } from '../shared/project-sync.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';
import { reportRegenerationFailure } from '../shared/generated-file.js';
import type { PaneOutput } from '../ui/pane.js';
import type { Hint } from '../ui/hints.js';
import type { NounModule } from '../noun-module.js';
import { junctionsDirFor, relationshipsDirFor } from '../../config/junctions-dir.js';
import { listEntityYamls } from '../../utils/find-yaml-files.js';
import {
	preflightEntityTargets,
	renderEntityTargets,
} from '../shared/entity-render.js';
import {
	printRejections,
	reportPreflightStop,
	type RunRejection,
} from '../shared/run-rejections.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface JunctionSummaryRow {
	name: string;
	left: string;
	right: string;
	hasRole: boolean;
	temporal: boolean;
	sourced: boolean;
	file: string;
}

function summarizeJunctionFile(filePath: string): JunctionSummaryRow | null {
	const result = loadJunctionFromYaml(filePath);
	if (!result.success) return null;
	const def = result.definition;
	const name = deriveJunctionName(def);
	const hasRole = hasIdentityRole(def.fields);
	return {
		name,
		left: def.between[0],
		right: def.between[1],
		hasRole,
		temporal: def.temporal ?? true,
		sourced: def.sourced ?? true,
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
	const junctionDir = junctionsDirFor(ctx.cwd);
	const files = listJunctionYamls(junctionDir);

	if (files.length === 0) {
		return {
			title: 'junctions',
			body: [
				'No junction definitions found.',
				'',
				`Create one at ${theme.system('junctions/<name>.yaml')} to get started.`,
			],
		};
	}

	const rows = files
		.map(summarizeJunctionFile)
		.filter((r): r is JunctionSummaryRow => r !== null);

	const nameCol = Math.max(4, ...rows.map((r) => r.name.length));
	const pairingCol = Math.max(7, ...rows.map((r) => `${r.left} × ${r.right}`.length));

	const body = rows.map((r) => {
		const pairing = `${r.left} × ${r.right}`;
		const flags = [
			r.hasRole ? 'role' : '',
			r.temporal ? 'temporal' : '',
			r.sourced ? 'sourced' : '',
		]
			.filter(Boolean)
			.join(', ');
		return `${theme.system(icons.bullet)} ${padRight(r.name, nameCol)}  ${theme.muted(
			padRight(pairing, pairingCol)
		)}  ${theme.muted(flags)}`;
	});

	return {
		title: 'junctions',
		body,
		footer: `${rows.length} junctions`,
	};
}

async function hints(_ctx: Context): Promise<Hint[]> {
	return [
		{ command: 'codegen junction new <file>', description: 'Generate one junction' },
		{ command: 'codegen junction new --all', description: 'Generate all junctions' },
		{ command: 'codegen junction list', description: 'List junction definitions' },
	];
}

// ---------------------------------------------------------------------------
// JunctionNewCommand
// ---------------------------------------------------------------------------

export class JunctionNewCommand extends Command {
	static paths = [['junction', 'new']];
	static usage = Command.Usage({
		description: 'Generate code for one or more junctions from YAML',
		examples: [
			['Generate a single junction', 'codegen junction new junctions/opportunity_contact.yaml'],
			['Generate all junctions', 'codegen junction new --all'],
			['Preview without writing', 'codegen junction new junctions/opportunity_contact.yaml --dry-run'],
		],
	});

	yaml = Option.String({ required: false });
	all = Option.Boolean('--all', false);
	dryRun = Option.Boolean('--dry-run', false);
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

		const refusal = storageOnlyRefusal(ctx, 'junction new') ?? patternStackRelationshipYamlsRefusal(ctx, 'junction new');
		const patternStackWiring = isPatternStackWiring(configOrDefaults(ctx.config).target);
		if (refusal) {
			printError(refusal);
			return 1;
		}

		if (this.all && this.yaml) {
			printError('Pass either a YAML path or --all, not both.');
			return 2;
		}

		let targets: string[] = [];
		if (this.all) {
			const dir = junctionsDirFor(ctx.cwd);
			targets = listJunctionYamls(dir);
			if (targets.length === 0) {
				printError(`No junction YAML files found in ${dir}`);
				return 1;
			}
		} else if (this.yaml) {
			targets = [path.resolve(ctx.cwd, this.yaml)];
		} else {
			printError('Missing YAML path. Pass a file or --all.');
			return 2;
		}

		// Pre-flight: every target lives under junctions/ and validates. A junction
		// outside that directory would get its own files but no fan-out: both
		// parents render the fan-out from the junction YAMLs under junctions/
		// (JUNC-0, #678), so such a target is rejected, not silently half-wired.
		const junctionsDir = junctionsDirFor(ctx.cwd);
		const validated: Array<{ file: string; name: string; between: [string, string] }> = [];
		const invalid: RunRejection[] = [];
		for (const file of targets) {
			const rel = path.relative(junctionsDir, file);
			if (rel.startsWith('..') || path.isAbsolute(rel)) {
				invalid.push({
					file,
					message: `not under ${path.relative(ctx.cwd, junctionsDir) || junctionsDir}/ — both parents render a junction's fan-out from that directory; move the file there`,
				});
				continue;
			}
			const result = loadJunctionFromYaml(file);
			if (result.success) {
				const def = result.definition;
				validated.push({ file, name: deriveJunctionName(def), between: def.between });
			} else {
				invalid.push({ file, message: result.error, details: result.details });
			}
		}

		// SCOPE-1: this writes the relations manifest, so the app's client must be scoped first.
		const clientCheck = scopedClientPreflight('junction new', ctx);
		if (clientCheck === null) return 1;

		// Git safety
		if (!this.force) {
			const outputRoots = projectLayout(ctx.cwd, ctx.config);
			const gitCheck = checkGitSafety([outputRoots.backendSrc, outputRoots.modules, outputRoots.generated], ctx.cwd);
			if (gitCheck.inRepo && !gitCheck.clean) {
				printWarning(
					`Uncommitted changes in ${gitCheck.dirty.length} generated-output files. Pass --force to overwrite.`
				);
				if (!isJsonMode()) return 1;
			}
		}

		// The parents (JUNC-0, #678). Each junction is mirrored onto both of its
		// endpoints' service + module, which their OWN templates render from the
		// junction YAMLs — so a junction is wired by re-rendering both endpoints
		// through `entity new`'s per-target path (its pre-flight, then hygen),
		// never by injecting. Both endpoints, whatever `expose_on_parent` says: a
		// side switched off must lose its fan-out. Pre-flighted before anything is
		// written; a rejection stops the run as it would stop `entity new`.
		const layout = projectLayout(ctx.cwd, ctx.config);
		const entityFileByName = new Map<string, string>();
		for (const file of listEntityYamls(layout.entities, layout.nonEntityDirs)) {
			const result = loadEntityFromYaml(file);
			if (result.success) entityFileByName.set(result.definition.entity.name, file);
		}
		// An endpoint with no entity YAML is not looked up here: the entity
		// pre-flight's junction-set check reports it (run-level), once.
		const parentTargets = [...new Set(validated.flatMap((v) => v.between))]
			.sort()
			.flatMap((name) => entityFileByName.get(name) ?? []);
		const parents = await preflightEntityTargets(ctx, parentTargets);
		// The junction-set check re-reports a target that already failed its own
		// load (same file): each file is reported once, by its per-target entry.
		const invalidFiles = new Set(invalid.map((i) => i.file));
		const rejections = [
			...invalid,
			...parents.invalid,
			...parents.runRejections.filter((r) => r.file === null || !invalidFiles.has(r.file)),
		];
		if (rejections.length > 0) {
			printRejections(rejections);
			return reportPreflightStop('junction new', rejections);
		}
		const parentNamesToRender = parents.validated.map((p) => p.name);

		// PW-3c: under pattern-stack wiring, plan the composition before writing anything, so its refusal (a junction across two
		// modules, a cycle) stops the run here — and the dry run predicts it.
		let plannedComposition: string[] = [];
		if (patternStackWiring) {
			try {
				plannedComposition = planPatternStackComposition(ctx).map((f) => f.path);
			} catch (err: unknown) {
				printError(err instanceof Error ? err.message : String(err));
				return 1;
			}
		}

		if (this.dryRun) {
			// ACCESS-1: the access step the real run ends with, so the dry run predicts its exit code.
			const planned = {
				ctx,
				entitiesDir: projectLayout(ctx.cwd, ctx.config).entities,
				junctionsDir,
				generatedDir: projectLayout(ctx.cwd, ctx.config).generated,
				dryRun: true,
			};
			const accessPlan = await runAccessPostStep(planned);
			const syncPlan = await runSyncPostStep(planned);
			if (isJsonMode()) {
				printJson({
					command: 'junction new',
					...clientCheck,
					dryRun: true,
					junctions: validated.map((v) => ({ name: v.name, file: v.file })),
					parents: parentNamesToRender,
					...(patternStackWiring ? { composition: plannedComposition } : {}),
					totals: { planned: validated.length },
					access: accessPlan.report,
					sync: syncPlan.report,
				});
			} else {
				printInfo(`Dry run — ${validated.length} junctions would be generated:`);
				for (const v of validated) {
					console.log(`  ${theme.muted(icons.arrow)} ${v.name}  ${theme.muted(v.file)}`);
				}
				printInfo(`and ${parentNamesToRender.length} parent entities re-rendered: ${parentNamesToRender.join(', ')}`);
				for (const f of plannedComposition) printInfo(`[dry run] composition: ${path.relative(ctx.cwd, f)}`);
			}
			return accessPlan.ok && syncPlan.ok ? 0 : 1;
		}

		// Invoke Hygen for each validated target.
		const succeeded: string[] = [];
		const failed: Array<{ name: string; file: string; message: string }> = [];
		for (const v of validated) {
			if (!isJsonMode()) {
				printInfo(`generating ${v.name}`);
			}
			const res = invokeJunctionNew(v.file, ctx.cwd, ctx.configPath);
			if (res.ok) {
				succeeded.push(v.name);
				if (!isJsonMode()) printSuccess(`${v.name}`);
			} else {
				failed.push({
					name: v.name,
					file: v.file,
					message: res.stderr ?? 'Hygen invocation failed',
				});
				if (!isJsonMode()) printError(`${v.name} — ${res.stderr ?? 'failed'}`);
			}
		}

		// Re-render the parents: their service + module now carry the fan-out of
		// every junction in the YAML set (JUNC-0).
		const parentResult = renderEntityTargets(ctx, parents.validated, { continueOnError: true });

		// Regenerate barrels so new junction modules land in GENERATED_MODULES
		// and src/generated/schema.ts. Mirrors what `entity new` and `relationship new` do.
		const entitiesDir = projectLayout(ctx.cwd, ctx.config).entities;
		const relationshipsDir = relationshipsDirFor(ctx.cwd);
		const generatedDir = projectLayout(ctx.cwd, ctx.config).generated;
		// The app imports both barrels: a failed regeneration fails the command,
		// naming the file (JOBS-0, #655).
		let barrelResult: Awaited<ReturnType<typeof regenerateBarrels>>;
		try {
			barrelResult = await regenerateBarrels({
				ctx,
				entitiesDir,
				nonEntityDirs: projectLayout(ctx.cwd, ctx.config).nonEntityDirs,
				relationshipsDir,
				junctionsDir,
				generatedDir,
				// PW-3c: pattern-stack wiring has no Nest modules barrel; the junction tables still join the schema barrel.
				modulesBarrel: !patternStackWiring,
				junctions: true,
			});
		} catch (err: unknown) {
			return reportRegenerationFailure('junction new', err);
		}
		// As `entity new` does: `schema.ts` has the subsystems' tables from here on (SCHEMA-1).
		const checks = withDrizzleConfigWarning(ctx, clientCheck);

		// Relations manifest (REL-1, ADR-044). Whole-set, like the barrels above.
		// NOT warn-but-don't-fail: the emitted `database.module.ts` imports the
		// manifest, so continuing past a failure ships a project that does not
		// compile (docs/specs/REL-1.md §3).
		let relationsResult: Awaited<ReturnType<typeof regenerateRelationsManifest>> | null = null;
		let relationsFailed = false;
		try {
			relationsResult = await regenerateRelationsManifest({
				ctx,
				entitiesDir,
				junctionsDir,
				generatedDir,
			});
			if (!isJsonMode()) {
				for (const warning of relationsResult.warnings) {
					printWarning(`relations: ${warning}`);
				}
				printInfo(
					`relations manifest regenerated → ${path.relative(ctx.cwd, relationsResult.file)}`,
				);
			}
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			relationsFailed = true;
			printError(`relations manifest generation failed — ${msg}`);
		}

		// Access (ACCESS-1): a junction's fan-out adds methods to its parents' services, and each needs a permission.
		const accessStep = await runAccessPostStep({ ctx, entitiesDir, junctionsDir, generatedDir });
		// Sync (SYNC-1): `electric.sql`, whole-set like the manifest: a junction's parents are re-rendered from the entity
		// YAML of now, so the file that publishes their tables is too.
		const syncStep = await runSyncPostStep({ ctx, entitiesDir, junctionsDir, generatedDir });

		// PW-3c: under pattern-stack wiring the composition holds each junction in its ends' module, so it is rewritten too.
		let patternStackResult: ReturnType<typeof writePatternStackComposition> | null = null;
		// A failed relations manifest skips it and falls through to the summary, as the Nest path does.
		if (patternStackWiring && !relationsFailed) {
			try {
				patternStackResult = writePatternStackComposition(ctx);
			} catch (err: unknown) {
				return reportRegenerationFailure('junction new', err);
			}
		}

		if (isJsonMode()) {
			printJson({
				command: 'junction new',
				...checks,
				totals: {
					succeeded: succeeded.length,
					failed: failed.length,
				},
				succeeded,
				failed,
				parents: { succeeded: parentResult.succeeded, failed: parentResult.failed },
				...(patternStackResult
					? { composition: patternStackResult.files.map((f) => f.path), removed: patternStackResult.removed, behind: patternStackResult.behind, needs: patternStackResult.needs, undescribed: patternStackResult.undescribed }
					: {}),
				barrels: {
					modules: patternStackWiring ? null : barrelResult.modulesBarrel,
					schema: barrelResult.schemaBarrel,
					entityCount: barrelResult.entityCount,
				},
				access: accessStep.report,
				sync: syncStep.report,
			});
		} else {
			const total = validated.length;
			console.log('');
			if (failed.length === 0) {
				printSuccess(`${total} junctions · ${succeeded.length} succeeded`);
			} else {
				printWarning(
					`${total} junctions · ${succeeded.length} succeeded · ${failed.length} failed`
				);
			}
			if (parentResult.failed.length === 0) {
				printSuccess(`${parentResult.succeeded.length} parent entities re-rendered (junction fan-out)`);
			} else {
				printWarning(
					`${parentResult.succeeded.length + parentResult.failed.length} parent entities · ${parentResult.failed.length} failed`,
				);
			}
			// The modules barrel is written under nest only, whether or not the composition ran (a failed relations
			// manifest skips it).
			if (patternStackWiring) {
				printInfo(`schema barrel regenerated → ${path.relative(ctx.cwd, barrelResult.schemaBarrel)}`);
				if (patternStackResult) printPatternStackComposition(ctx, patternStackResult);
			} else {
				printInfo(
					`barrels regenerated (${barrelResult.entityCount} modules) → ${path.relative(ctx.cwd, barrelResult.modulesBarrel)}, ${path.relative(ctx.cwd, barrelResult.schemaBarrel)}`,
				);
			}
		}

		return failed.length === 0 && parentResult.failed.length === 0 && !relationsFailed && accessStep.ok && syncStep.ok
			? 0
			: 1;
	}
}

// ---------------------------------------------------------------------------
// JunctionListCommand
// ---------------------------------------------------------------------------

export class JunctionListCommand extends Command {
	static paths = [['junction', 'list']];
	static usage = Command.Usage({
		description: 'List defined junctions as a table',
	});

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

		const junctionDir = junctionsDirFor(ctx.cwd);
		const files = listJunctionYamls(junctionDir);

		if (files.length === 0) {
			printInfo('No junction definitions found.');
			return 0;
		}

		const rows = files
			.map(summarizeJunctionFile)
			.filter((r): r is JunctionSummaryRow => r !== null);

		if (isJsonMode()) {
			printJson({
				command: 'junction list',
				junctions: rows,
			});
			return 0;
		}

		const nameW = Math.max(4, ...rows.map((r) => r.name.length));
		const leftW = Math.max(4, ...rows.map((r) => r.left.length));
		const rightW = Math.max(5, ...rows.map((r) => r.right.length));

		console.log(
			theme.muted(
				`${padRight('NAME', nameW)}  ${padRight('LEFT', leftW)}  ${padRight('RIGHT', rightW)}  ROLE  FLAGS`
			)
		);
		for (const r of rows) {
			const flags = [r.temporal ? 'T' : '', r.sourced ? 'S' : ''].filter(Boolean).join(',');
			console.log(
				`${padRight(r.name, nameW)}  ${padRight(r.left, leftW)}  ${padRight(r.right, rightW)}  ${padRight(r.hasRole ? 'yes' : 'no', 4)}  ${flags}`
			);
		}
		return 0;
	}
}

// ---------------------------------------------------------------------------
// NounModule default export
// ---------------------------------------------------------------------------

const junctionNoun: NounModule = {
	name: 'junction',
	commandClasses: [JunctionNewCommand, JunctionListCommand] as CommandClass[],
	summary,
	hints,
};

export default junctionNoun;
