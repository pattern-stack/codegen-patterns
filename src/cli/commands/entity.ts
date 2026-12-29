/**
 * Entity noun — codegen entity / entity new / entity list / entity validate
 *
 * Implements SPEC-CLI-02. Delegates actual generation to the shared Hygen
 * helper so behavior matches the legacy src/cli.ts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { findLeftovers, leftoversJson, printLeftovers, type Found } from '../shared/leftover-files.js';
import { Command, Option } from 'clipanion';
import type { CommandClass } from 'clipanion';

import type { AnalysisIssue } from '../../analyzer/types.js';
import { projectSyncMode } from '../../derived/sync/index.js';
import { analyzeDomain } from '../../index.js';
import { TablesConfigSchema, TenancyConfigSchema } from '../../schema/codegen-config.schema.js';
import { listEntityYamls } from '../../utils/find-yaml-files.js';
import { loadEntitiesFromYaml, loadEntityFromYaml } from '../../utils/yaml-loader.js';
import { configOrDefaults } from '../../config/project-config.js';
import { junctionsDirFor } from '../../config/junctions-dir.js';
import { validateCheckWords } from '../../parser/validate-check-words.js';

import { loadContext, type Context } from '../shared/context.js';
import { scopedClientWarnings } from '../shared/database-file.js';
import { wholeSetReport } from '../shared/entity-new-report.js';
import { preflightEntityTargets, printEmitsWarnings, renderEntityTargets } from '../shared/entity-render.js';
import { reportRegenerationFailure } from '../shared/generated-file.js';
import { guardOutput, type OutputGuard } from '../shared/output-guard.js';
import { openToEveryTenant } from '../shared/project-access.js';
import { projectLayout } from '../shared/project-layout.js';
import {
	printRejections,
	rejectionEntry,
	rejectionIssues,
	reportPreflightStop,
	type RejectionEntry,
} from '../shared/run-rejections.js';
import { plannedFiles, runWholeSet, WHOLE_SET_STEPS, type WholeSetResults } from '../shared/whole-set-steps.js';
import { entityNewArgs } from '../shared/hygen.js';

import { theme } from '../ui/theme.js';
import { icons } from '../ui/icons.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';
import type { PaneOutput } from '../ui/pane.js';
import type { Hint } from '../ui/hints.js';
import type { NounModule } from '../noun-module.js';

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

/**
 * What a whole run leaves behind. Looking changes nothing and fails nothing, so a look that can't be made is only said,
 * and added to the run's `warnings`.
 */
function lookForLeftovers(ctx: Context, warnings: string[], elsewhere: readonly string[] = []): Found[] | null {
	try {
		return findLeftovers(ctx, elsewhere);
	} catch (err: unknown) {
		const warning = `Could not look for files a removed entity left behind: ${err instanceof Error ? err.message : String(err)}`;
		warnings.push(warning);
		printWarning(warning);
		return null;
	}
}

// ---------------------------------------------------------------------------
// EntityNewCommand
// ---------------------------------------------------------------------------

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

	private guard: OutputGuard | null = null;

	async execute(): Promise<number> {
		try {
			return await this.generate();
		} finally {
			// GIT-1: however the run ended, what it wrote is codegen's.
			if (!this.dryRun) this.guard?.remember();
		}
	}

	private async generate(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});

		if (this.all && this.yaml) {
			printError('Pass either a YAML path or --all, not both.');
			return 2;
		}

		let targets: string[] = [];
		if (this.all) {
			const dir = projectLayout(ctx.cwd, ctx.config).entities;
			targets = listEntityYamls(dir, projectLayout(ctx.cwd, ctx.config).nonEntityDirs);
			if (targets.length === 0) {
				printError(`No entity YAML files found in ${dir}`);
				return 1;
			}
		} else if (this.yaml) {
			targets = [path.resolve(ctx.cwd, this.yaml)];
			// Every whole-set step reads the entities directory: an entity from elsewhere would have a service and routes, and
			// be in no barrel, no manifest and no access table.
			const { entities, nonEntityDirs } = projectLayout(ctx.cwd, ctx.config);
			const real = (file: string) => fs.realpathSync(file);
			if (fs.existsSync(targets[0]!) && !(fs.existsSync(entities) && listEntityYamls(entities, nonEntityDirs).map(real).includes(real(targets[0]!)))) {
				printError(
					`${path.relative(ctx.cwd, targets[0]!)} is not an entity file under ${path.relative(ctx.cwd, entities) || entities}/, so nothing else would know it: ` +
						'not the schema, not the relations, not the access table. Move the file there.',
				);
				return 1;
			}
		} else {
			printError('Missing YAML path. Pass a file or --all.');
			return 2;
		}

		// Everything that can refuse this run, before anything is written (CLI-2 §2): the call `entity validate` makes too.
		const { validated, invalid, runRejections, modelWarnings, emitsErrors, emitsWarnings, input, plan } = await preflightEntityTargets(ctx, targets);
		printEmitsWarnings(emitsWarnings);
		printRejections([...invalid, ...runRejections]);
		if (plan === null || (invalid.length > 0 && !this.continueOnError)) {
			return reportPreflightStop('entity new', [...invalid, ...runRejections]);
		}
		const warnings = [...modelWarnings, ...scopedClientWarnings(ctx)];
		for (const warning of warnings) printWarning(warning);

		this.guard = guardOutput(ctx, 'entity new', {
			force: this.force,
			planned: {
				files: plannedFiles(WHOLE_SET_STEPS[plan.target], plan.results),
				renders: validated.map((v) => ({ generator: 'entity', action: 'new', args: entityNewArgs(v.file), cwd: ctx.cwd, configPath: ctx.configPath })),
			},
		});
		if (this.guard === null) return 1;

		// The part of every payload that isn't the target's (`entity-new-report.ts`).
		const issue = (i: AnalysisIssue) => ({ entity: i.entity ?? null, type: i.type, message: i.message });
		const shared = (stepWarnings: readonly string[] = []) => ({
			...(warnings.length + stepWarnings.length > 0 ? { warnings: [...warnings, ...stepWarnings] } : {}),
			emits: { warnings: emitsWarnings.map(issue), errors: emitsErrors.map(issue) },
		});

		if (this.dryRun) {
			// The pre-flight's own plan: it ran every step, so there is nothing to run again.
			const report = wholeSetReport(ctx, 'planned', plan);
			// What the run's other steps remove is still there now, and is theirs to name.
			const leftovers =
				this.all && invalid.length === 0 ? lookForLeftovers(ctx, warnings, (report.json().removed as string[] | undefined) ?? []) : null;
			if (isJsonMode()) {
				printJson({
					command: 'entity new',
					dryRun: true,
					entities: validated.map((v) => ({ name: v.name, file: v.file })),
					totals: { planned: validated.length, invalid: invalid.length },
					invalid: invalid.map(rejectionEntry),
					...report.json(),
					...(leftovers ? { leftovers: leftoversJson(leftovers) } : {}),
					...shared(),
				});
			} else {
				printInfo(`Dry run — ${validated.length} entities would be generated:`);
				for (const v of validated) {
					console.log(`  ${theme.muted(icons.arrow)} ${v.name}  ${theme.muted(v.file)}`);
				}
				report.text();
				if (leftovers) printLeftovers(ctx, leftovers, { dryRun: true });
			}
			// A dry run predicts the real run's exit code: a rejected entity fails both, whatever `--continue-on-error` says.
			return invalid.length > 0 ? 1 : 0;
		}

		// Invoke Hygen for each validated target, then the whole-set steps the pre-flight planned.
		const rendered = renderEntityTargets(ctx, validated, { continueOnError: this.continueOnError });
		const { succeeded } = rendered;
		const failed: RejectionEntry[] = [...invalid.map(rejectionEntry), ...rendered.failed];
		let results: WholeSetResults;
		try {
			results = await runWholeSet(input);
		} catch (err: unknown) {
			// What the project got wrong was refused before Hygen, so this is a file that could not be written. The app
			// imports nearly all of them: it fails the command, naming the file (JOBS-0, #655; JOBS-1, #660).
			return reportRegenerationFailure('entity new', err);
		}

		for (const warning of results.results.barrels.warnings) printWarning(warning);
		const report = wholeSetReport(ctx, 'done', results);
		// Looked for once everything is written, and only after a whole run that did all of it.
		const leftovers = this.all && failed.length === 0 ? lookForLeftovers(ctx, warnings) : null;
		if (isJsonMode()) {
			printJson({
				command: 'entity new',
				totals: { succeeded: succeeded.length, failed: failed.length },
				succeeded,
				failed,
				...report.json(),
				...(leftovers ? { leftovers: leftoversJson(leftovers) } : {}),
				...shared(results.results.barrels.warnings),
			});
		} else {
			report.text();
			const total = validated.length + invalid.length;
			const open = openToEveryTenant('access' in results.results ? results.results.access.warnings : []).length;
			const last = `${total} entities · ${succeeded.length} succeeded${failed.length === 0 ? '' : ` · ${failed.length} failed`}`;
			if (failed.length === 0 && open === 0) printSuccess(last);
			else printWarning(open === 0 ? last : `${last} · ${open} open to every tenant, and nothing says that is meant`);
			if (leftovers) printLeftovers(ctx, leftovers);
		}
		return failed.length === 0 ? 0 : 1;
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
		description: 'Check the project as `entity new` would, without writing anything',
		details: `
			Exits 1 on anything \`entity new --all\` would refuse, and says what is at fault and why: the entity YAMLs and what they refer to, and everything else generation reads (junctions, events, jobs, providers, permissions, live feeds, patterns). It also reports what only this command looks at, such as a reference to an entity that does not exist.

			\`--strict\` fails on a warning too.
		`,
		examples: [
			['Check the project in this folder', 'codegen entity validate'],
			['Check another one', 'codegen entity validate --cwd ../other-app'],
		],
	});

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

		const { entities: directory, nonEntityDirs } = projectLayout(ctx.cwd, ctx.config);
		if (!fs.existsSync(directory)) {
			printError(`Directory not found: ${directory}`);
			return 1;
		}

		// The pre-flight first: it loads the app patterns (ADR-031) and capabilities (ADR-041), which the analysis
		// resolves by name.
		const { invalid, runRejections } = await preflightEntityTargets(ctx, listEntityYamls(directory, nonEntityDirs));
		const tenancyColumn = TenancyConfigSchema.parse(ctx.config?.tenancy ?? {}).column;
		const tablePrefix = TablesConfigSchema.parse(ctx.config?.tables ?? {}).prefix;
		const full = await analyzeDomain(directory, { nonEntityDirs, junctionsDir: junctionsDirFor(ctx.cwd), tenancyColumn, tablePrefix, syncMode: projectSyncMode(ctx.config), target: configOrDefaults(ctx.config).target });

		const analysed = full.issues.filter((i) => i.severity === 'error');
		const errors = [...analysed, ...rejectionIssues([...invalid, ...runRejections], analysed)];
		const warnings = full.issues.filter((i) => i.severity === 'warning');
		if (errors.length === 0) {
			const { successes } = loadEntitiesFromYaml(listEntityYamls(directory, nonEntityDirs));
			const { timezone: behaviorsTimezone } = configOrDefaults(ctx.config).behaviors;
			warnings.push(...validateCheckWords(successes, { tenancyColumn, tablePrefix, behaviorsTimezone }));
		}

		if (isJsonMode()) {
			printJson({
				command: 'entity validate',
				directory,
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

		const line = (i: { entity?: string; path?: string; message: string }) =>
			[i.entity ?? i.path, i.message].filter(Boolean).join(': ');
		if (errors.length === 0) {
			printSuccess(`All entities validated — ${full.entities.length} checked`);
		} else {
			printError(`${errors.length} validation errors`);
			for (const e of errors) console.log(`  ${theme.error(icons.error)} ${line(e)}`);
		}
		for (const w of warnings) printWarning(line(w));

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
