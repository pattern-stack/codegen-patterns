/**
 * Project noun — codegen project / init / scan / config / inspect / graph
 *
 * Implements the `project` surface:
 *   - codegen project           summary pane (initialized? framework? config?)
 *   - codegen project init      scaffold a consumer project (see init-scaffold.ts)
 *   - codegen project scan      run scanner + propose/write codegen.config.yaml
 *   - codegen project config    print resolved config (YAML or JSON)
 *   - codegen project inspect   legacy analyze/stats/doc/manifest/suggestions
 *   - codegen project graph     visualize entity-relationship graph in browser
 *   - codegen project surface   the derived backend API surface (ADR-046)
 *   - codegen project access    who can do what: permissions, roles, where each grant comes from (ADR-049)
 *
 * Legacy verbs (`analyze`, `stats`, `doc`, `manifest`, `suggestions`) from
 * `src/cli.ts` are hosted under `codegen project inspect --kind <k>` to keep
 * the noun surface tidy while preserving behavior.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Command, Option } from 'clipanion';
import type { CommandClass } from 'clipanion';
import { stringify as stringifyYaml } from 'yaml';

import { analyzeDomain } from '../../index.js';
import { junctionsDirFor, relationshipsDirFor } from '../../config/junctions-dir.js';
import { loadAppPatternsForCli, patternLoadIssues } from '../shared/pattern-globs.js';
import { serializeDomainGraph } from '../../analyzer/serialize-graph.js';
import {
	suggestTransitiveRelationships,
	readManifest,
	writeManifest,
	buildManifest,
	isManifestStale,
	getPendingSuggestions,
	updateSuggestionStatus,
	updateAllSuggestionStatus,
	getManifestDir,
} from '../../analyzer/index.js';
import { formatConsole } from '../../formatters/console-formatter.js';
import { analysisPayload, statsPayload } from '../../formatters/json-formatter.js';
import { formatMarkdown } from '../../formatters/markdown-formatter.js';
import { scanProject, generateConfig } from '../../scanner/index.js';
import type { ProposedConfig } from '../../scanner/config-generator.js';
import {
	configOrDefaults,
	parseCodegenConfig,
} from '../../config/project-config.js';
import { projectLayout } from '../shared/project-layout.js';
import { loadProjectSurface, rejectionsPayload, surfacePreflight } from '../shared/project-surface.js';
import { definitionSetRejections } from '../shared/entity-render.js';
import { printRejections, reportPreflightStop, type RejectionEntry, type RunRejection } from '../shared/run-rejections.js';

import { loadContext, type Context } from '../shared/context.js';
import {
	buildInitPlan,
	INSTALL_LINES,
	InitRefusal,
	writePlan,
	type InitPlan,
} from '../shared/init-scaffold.js';
import { supportedTargetApps, TARGET_WIRINGS, targetAppRow, type TargetHttp, type TargetWiring } from '../../targets/apps.js';
import { SUBSYSTEMS } from '../shared/subsystem-detect.js';
import { ProjectUpgradeOpenapiCommand } from './project-upgrade-openapi.js';
import { ProjectUpgradeAuthCommand } from './project-upgrade-auth.js';
import { ProjectUpdateCommand } from './project-update.js';
import { ProjectSettingsCommand } from './project-settings.js';
import { ProjectAccessCommand } from './project-access.js';
import { ProjectSyncCommand } from './project-sync.js';
import { runSkillsInstall } from './skills.js';

import { theme } from '../ui/theme.js';
import { icons } from '../ui/icons.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';
import type { PaneOutput } from '../ui/pane.js';
import type { Hint } from '../ui/hints.js';
import type { NounModule } from '../noun-module.js';
import { TablesConfigSchema, TenancyConfigSchema } from '../../schema/codegen-config.schema.js';
import { projectSyncMode } from '../../derived/sync/index.js';
import type { EntityApiSurface, ProjectApiSurface } from '../../derived/api/types.js';

// ---------------------------------------------------------------------------
// summary + hints
// ---------------------------------------------------------------------------

async function summary(ctx: Context): Promise<PaneOutput> {
	if (!ctx.isInitialized) {
		return {
			title: 'project',
			body: [
				`${theme.warning(icons.warning)} project not initialized`,
				'',
				'  no codegen.config.yaml detected',
				'  no entities/ directory detected',
			],
			footer: `cwd: ${ctx.cwd}`,
		};
	}

	const body: string[] = [];
	body.push(`${theme.success(icons.check)} project initialized`);
	body.push('');
	body.push(`  config:       ${ctx.configPath ?? '(none)'}`);

	const fw = ctx.framework?.framework?.detected ?? 'unknown';
	const orm = ctx.framework?.orm?.detected ?? 'unknown';
	const generated = configOrDefaults(ctx.config).paths.generated;

	body.push(`  framework:    ${fw}`);
	body.push(`  orm:          ${orm}`);
	body.push(`  entities:     ${ctx.entityCount}`);
	body.push(`  subsystems:   ${ctx.installedSubsystems.length}/${SUBSYSTEMS.length} installed`);
	body.push(`  generated:    ${generated}`);

	return {
		title: 'project',
		body,
		footer: `cwd: ${ctx.cwd}`,
	};
}

async function hints(ctx: Context): Promise<Hint[]> {
	if (!ctx.isInitialized) {
		return [
			{ command: 'codegen init', description: 'Scaffold consumer project' },
			{ command: 'codegen project scan', description: 'Detect framework + ORM' },
		];
	}
	const out: Hint[] = [
		{ command: 'codegen project config', description: 'Print resolved config' },
	];
	if (ctx.entityCount === 0) {
		out.push({
			command: 'codegen entity new entities/<name>.yaml',
			description: 'Generate first entity',
		});
	} else {
		out.push({ command: 'codegen entity', description: 'Entity summary + hints' });
	}
	if (ctx.installedSubsystems.length < SUBSYSTEMS.length) {
		out.push({
			command: 'codegen subsystem',
			description: 'Install events/jobs/cache/storage/…',
		});
	}
	return out;
}

// ---------------------------------------------------------------------------
// ProjectInitCommand
// ---------------------------------------------------------------------------

export class ProjectInitCommand extends Command {
	static paths = [['project', 'init']];
	static usage = Command.Usage({
		description: 'Scaffold a consumer project (config, shims, barrels, app.module)',
		examples: [
			['Initialize with defaults (package runtime)', 'codegen project init --yes'],
			['Vendored runtime (legacy @shared/** model)', 'codegen project init --yes --runtime vendored'],
			['No NestJS: modules composed with @pattern-stack/wiring', 'codegen project init --yes --wiring pattern-stack'],
			['No NestJS, with Hono routes over the commands', 'codegen project init --yes --wiring pattern-stack --http hono'],
			['Preview without writing', 'codegen project init --dry-run'],
			['Create tsconfig if missing', 'codegen project init --yes --with-tsconfig'],
			['Overwrite existing shims', 'codegen project init --force'],
		],
	});

	yes = Option.Boolean('--yes,-y', false);
	dryRun = Option.Boolean('--dry-run', false);
	force = Option.Boolean('--force', false);
	withTsconfig = Option.Boolean('--with-tsconfig', false);
	// Runtime mode (ADR-037). `package` (default) ⇒ depend on the npm package,
	// vendor nothing; `vendored` ⇒ vendor src/shared/** and import via @shared/*.
	runtime = Option.String('--runtime', 'package');
	// `target.wiring` (PW-4): `nest` or `pattern-stack`. Absent ⇒ the existing config's, else `nest`.
	wiring = Option.String('--wiring', { required: false });
	http = Option.String('--http', { required: false });
	// Vendor consumer skills into .claude/skills by default; opt out with --no-skills.
	skills = Option.Boolean('--skills', true);
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({
			cwd: this.cwd,
			json: this.json,
			skipDetection: false,
		});

		const runtimeMode = this.runtime === 'vendored' ? 'vendored' : 'package';
		if (this.runtime !== 'package' && this.runtime !== 'vendored' && !isJsonMode()) {
			printWarning(
				`--runtime '${this.runtime}' is not recognized (expected 'package' or 'vendored'); using 'package'.`,
			);
		}

		if (this.wiring !== undefined && !(TARGET_WIRINGS as readonly string[]).includes(this.wiring)) {
			printError(`--wiring '${this.wiring}' is not recognized (expected ${TARGET_WIRINGS.map((w) => `'${w}'`).join(' or ')}).`);
			return 1;
		}
		// H-1b: `--http` picks the HTTP layer; the pair must be one of TARGET_APPS' rows.
		if (this.http !== undefined && !targetAppRow({ wiring: this.wiring ?? 'pattern-stack', http: this.http })) {
			printError(`--wiring ${this.wiring ?? 'pattern-stack'} --http ${this.http} is not a supported app; supported: ${supportedTargetApps().join(', ')}`);
			return 1;
		}

		let plan: InitPlan;
		try {
			plan = await buildInitPlan(ctx, {
				cwd: ctx.cwd,
				force: this.force,
				withTsconfig: this.withTsconfig,
				skipScan: false,
				runtimeMode,
				wiring: this.wiring as TargetWiring | undefined,
				http: this.http as TargetHttp | undefined,
			});
		} catch (err) {
			if (!(err instanceof InitRefusal)) throw err;
			printError(err.message);
			return 1;
		}

		if (this.force && !isJsonMode()) {
			printWarning('--force: existing scaffold files will be overwritten.');
		}

		if (this.dryRun) {
			return renderPlanOnly(plan, { dryRun: true });
		}

		if (!this.yes && !isJsonMode()) {
			renderPlanOnly(plan, { dryRun: false });
			console.log('');
			const confirmed = await askConfirm('Proceed?');
			if (!confirmed) {
				printInfo('Aborted.');
				return 0;
			}
			console.log('');
		}

		const result = writePlan(plan);

		// Vendor consumer skills into .claude/skills (opt out with --no-skills).
		// Soft-fail — a skills hiccup must not fail the scaffold.
		const skillsResult = this.skills ? runSkillsInstall({ cwd: ctx.cwd, dryRun: false }) : null;

		if (isJsonMode()) {
			printJson({
				command: 'project init',
				summary: plan.summary,
				planned: plan.entries.length,
				created: result.created.map((e) => e.relPath),
				merged: result.merged.map((e) => e.relPath),
				overwritten: result.overwritten.map((e) => e.relPath),
				skipped: result.skipped.map((e) => ({ path: e.relPath, reason: e.reason })),
				skills:
					skillsResult && skillsResult.report
						? {
								created: skillsResult.report.created.length,
								updated: skillsResult.report.updated.length,
								unchanged: skillsResult.report.unchanged.length,
							}
						: null,
			});
			return 0;
		}

		printSuccess('project init complete');
		console.log('');
		console.log(`  ${theme.muted('framework:')}    ${plan.summary.framework}`);
		console.log(`  ${theme.muted('orm:')}          ${plan.summary.orm}`);
		console.log(`  ${theme.muted('frontend:')}     ${plan.summary.frontend}`);
		console.log(`  ${theme.muted('wiring:')}       ${plan.summary.wiring}`);
		console.log('');

		for (const e of result.created) {
			console.log(`  ${theme.success(icons.check)} ${theme.muted('create  ')} ${e.relPath}`);
		}
		for (const e of result.merged) {
			console.log(
				`  ${theme.success(icons.check)} ${theme.muted('merge   ')} ${e.relPath}${
					e.reason ? theme.muted('  (' + e.reason + ')') : ''
				}`
			);
		}
		for (const e of result.overwritten) {
			console.log(
				`  ${theme.warning(icons.warning)} ${theme.muted('replace ')} ${e.relPath}`
			);
		}
		for (const e of result.skipped) {
			console.log(
				`  ${theme.muted(icons.dash)} ${theme.muted('skip    ')} ${e.relPath}${
					e.reason ? theme.muted('  (' + e.reason + ')') : ''
				}`
			);
		}
		if (skillsResult?.report) {
			const r = skillsResult.report;
			console.log(
				`  ${theme.success(icons.check)} ${theme.muted('skills  ')} .claude/skills/ ${theme.muted(
					`(${r.created.length} new, ${r.updated.length} updated, ${r.unchanged.length} unchanged)`,
				)}`,
			);
		} else if (!this.skills) {
			console.log(
				`  ${theme.muted(icons.dash)} ${theme.muted('skip    ')} .claude/skills/ ${theme.muted('(--no-skills)')}`,
			);
		} else if (skillsResult && !skillsResult.ok) {
			console.log(
				`  ${theme.warning(icons.warning)} ${theme.muted('skills  ')} ${theme.muted(skillsResult.error ?? 'skills install failed')}`,
			);
		}
		console.log('');
		printInfo('Next steps:');
		console.log('  1. Install the peer and dev dependencies (npm / pnpm: same packages):');
		// H-1b: the HTTP layer's packages, from its row (none for `http: none`).
		const httpLine = plan.summary.httpPackages.length > 0 ? [`bun add ${plan.summary.httpPackages.join(' ')}`] : [];
		for (const line of [...INSTALL_LINES[plan.summary.wiring], ...httpLine]) {
			console.log(`       ${theme.system(line)}`);
		}
		console.log(
			`  2. ${theme.system('codegen entity new entities/<file>.yaml')} to generate your first entity`
		);
		console.log(`  3. ${theme.system('bunx tsc --noEmit')} to verify the scaffold typechecks`);
		console.log(
			`  4. Set ${theme.system('DATABASE_URL')} in .env, then ${theme.system('bunx drizzle-kit push')} to create the tables and ${theme.system(`bun ${path.relative(ctx.cwd, projectLayout(ctx.cwd, ctx.config).mainTs)}`)} to run`,
		);

		return 0;
	}
}

function askConfirm(question: string): Promise<boolean> {
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	return new Promise((resolve) => {
		rl.question(`${question} [Y/n] `, (answer) => {
			rl.close();
			resolve(answer.trim().toLowerCase() !== 'n');
		});
	});
}

function renderPlanOnly(plan: InitPlan, opts: { dryRun: boolean }): number {
	if (isJsonMode()) {
		printJson({
			command: 'project init',
			dryRun: opts.dryRun,
			summary: plan.summary,
			entries: plan.entries.map((e) => ({
				path: e.relPath,
				action: e.action,
				reason: e.reason,
				directory: Boolean(e.directory),
			})),
		});
		return 0;
	}
	printInfo(`Dry run — ${plan.entries.length} entries planned`);
	console.log('');
	console.log(`  ${theme.muted('framework:')}    ${plan.summary.framework}`);
	console.log(`  ${theme.muted('orm:')}          ${plan.summary.orm}`);
	console.log('');
	for (const e of plan.entries) {
		const icon =
			e.action === 'create'
				? theme.success(icons.check)
				: e.action === 'merge'
					? theme.success(icons.arrow)
					: e.action === 'overwrite'
						? theme.warning(icons.warning)
						: theme.muted(icons.dash);
		const tag = e.action.padEnd(8);
		const reason = e.reason ? `  ${theme.muted('(' + e.reason + ')')}` : '';
		console.log(`  ${icon} ${theme.muted(tag)} ${e.relPath}${reason}`);
	}
	return 0;
}

// ---------------------------------------------------------------------------
// ProjectScanCommand
// ---------------------------------------------------------------------------


/**
 * The `codegen.config.yaml` a scan proposes: only keys `CodegenConfigSchema`
 * declares (CFG-0). The detected framework, ORM, file-naming conventions,
 * layer paths and confidence scores are reported on the console and in
 * `--json`, not written — nothing reads them from the config. ARCH-1 (#682)
 * dropped the proposed `naming:` block with the key itself.
 * Validated before it is shown or written, so a scan never proposes a config
 * the loader rejects.
 */
export function proposedConfigYaml(config: ProposedConfig): Record<string, unknown> {
	const paths: Record<string, string> = { backend_src: config.paths.backend_src };
	if (config.paths.frontend_src) paths.frontend_src = config.paths.frontend_src;
	const yamlConfig = { paths, generate: config.generate };
	parseCodegenConfig(yamlConfig, '<project scan>');
	return yamlConfig;
}

export class ProjectScanCommand extends Command {
	static paths = [['project', 'scan']];
	static usage = Command.Usage({
		description: 'Detect framework/ORM/architecture and propose a codegen.config.yaml',
		examples: [
			['Scan the current directory', 'codegen project scan'],
			['Write config without prompting', 'codegen project scan --write'],
			['Preview only', 'codegen project scan --dry-run'],
		],
	});

	directory = Option.String({ required: false });
	write = Option.Boolean('--write', false);
	dryRun = Option.Boolean('--dry-run', false);
	verbose = Option.Boolean('--verbose,-v', false);
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const baseCwd = this.cwd ? path.resolve(this.cwd) : process.cwd();
		const target = this.directory ? path.resolve(baseCwd, this.directory) : baseCwd;

		if (!fs.existsSync(target)) {
			printError(`Directory not found: ${target}`);
			return 1;
		}

		const profile = await scanProject({ directory: target });
		const config = generateConfig(profile);

		const yamlConfig = proposedConfigYaml(config);
		const yamlText = stringifyYaml(yamlConfig, { indent: 2 });

		if (isJsonMode()) {
			printJson({
				command: 'project scan',
				directory: target,
				profile,
				proposed: config,
			});
			return 0;
		}

		printInfo(`Scanned ${target}`);
		console.log('');
		console.log(
			`  framework:    ${profile.framework.detected} ${theme.muted('(' + profile.framework.confidence + '%)')}`
		);
		console.log(
			`  orm:          ${profile.orm.detected} ${theme.muted('(' + profile.orm.confidence + '%)')}`
		);
		console.log(
			`  architecture: ${profile.architecture.detected} ${theme.muted('(' + profile.architecture.confidence + '%)')}`
		);
		console.log(
			`  naming:       ${profile.naming.fileCase.detected} ${theme.muted('(' + profile.naming.fileCase.confidence + '%)')}`
		);

		if (this.verbose) {
			console.log('');
			printMutedBlock('Evidence', [
				`framework:    ${profile.framework.evidence.join(', ') || '—'}`,
				`orm:          ${profile.orm.evidence.join(', ') || '—'}`,
				`architecture: ${profile.architecture.evidence.join(', ') || '—'}`,
			]);
		}

		const outPath = path.join(target, 'codegen.config.yaml');
		const existsNow = fs.existsSync(outPath);

		if (this.dryRun) {
			console.log('');
			printInfo('Dry run — proposed codegen.config.yaml:');
			console.log('');
			console.log(yamlText);
			return 0;
		}

		if (this.write) {
			if (existsNow) {
				printWarning(`${outPath} already exists — pass --force via edit; skipping.`);
				return 0;
			}
			fs.writeFileSync(outPath, yamlText);
			printSuccess(`wrote ${outPath}`);
			return 0;
		}

		console.log('');
		printInfo(
			`Preview — re-run with ${theme.system('--write')} to save to ${theme.muted('codegen.config.yaml')}`
		);
		console.log('');
		console.log(yamlText);
		return 0;
	}
}

function printMutedBlock(title: string, lines: string[]): void {
	if (isJsonMode()) return;
	console.log(theme.muted(title + ':'));
	for (const l of lines) console.log(theme.muted('  ' + l));
}

// ---------------------------------------------------------------------------
// ProjectConfigCommand
// ---------------------------------------------------------------------------

export class ProjectConfigCommand extends Command {
	static paths = [['project', 'config']];
	static usage = Command.Usage({
		description: 'Print the resolved codegen config (YAML or JSON)',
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

		const resolved = {
			configPath: ctx.configPath,
			cwd: ctx.cwd,
			isInitialized: ctx.isInitialized,
			entityCount: ctx.entityCount,
			entitiesDir: projectLayout(ctx.cwd, ctx.config).entities,
			config: ctx.config ?? {},
		};

		if (isJsonMode()) {
			printJson({ command: 'project config', ...resolved });
			return 0;
		}

		if (!ctx.isInitialized) {
			printWarning('project is not initialized');
			printInfo(`run ${theme.system('codegen init')} to scaffold a project`);
			return 0;
		}

		printInfo(`config: ${ctx.configPath ?? '(none)'}`);
		console.log('');
		console.log(stringifyYaml(ctx.config ?? {}, { indent: 2 }));
		return 0;
	}
}

// ---------------------------------------------------------------------------
// ProjectInspectCommand — analyze/stats/doc/manifest/suggestions
// ---------------------------------------------------------------------------

type InspectKind = 'analyze' | 'stats' | 'doc' | 'manifest' | 'suggestions';

export class ProjectInspectCommand extends Command {
	static paths = [['project', 'inspect']];
	static usage = Command.Usage({
		description: 'Domain analysis, statistics, documentation, and manifest operations',
		examples: [
			['Full analysis', 'codegen project inspect --kind analyze'],
			['Statistics only', 'codegen project inspect --kind stats'],
			['Markdown docs', 'codegen project inspect --kind doc --output domain.md'],
			['Refresh manifest', 'codegen project inspect --kind manifest --force'],
			['Review suggestions', 'codegen project inspect --kind suggestions'],
		],
	});

	kind = Option.String('--kind', { required: true });
	dir = Option.String({ required: false });
	format = Option.String('--format', 'console');
	output = Option.String('--output,-o', { required: false });
	strict = Option.Boolean('--strict', false);
	entity = Option.String('--entity', { required: false });
	force = Option.Boolean('--force', false);
	accept = Option.String('--accept', { required: false });
	skip = Option.String('--skip', { required: false });
	acceptAll = Option.Boolean('--accept-all', false);
	skipAll = Option.Boolean('--skip-all', false);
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

		const kind = this.kind as InspectKind;

		if (kind === 'suggestions') {
			return this.runSuggestions(ctx);
		}
		if (kind === 'manifest') {
			return this.runManifest(ctx);
		}
		if (kind === 'analyze' || kind === 'stats' || kind === 'doc') {
			return this.runAnalysis(ctx, kind);
		}

		printError(
			`Unknown --kind '${this.kind}'. Valid: analyze, stats, doc, manifest, suggestions`
		);
		return 2;
	}

	private resolveEntitiesDir(ctx: Context): string {
		return this.dir ? path.resolve(ctx.cwd, this.dir) : projectLayout(ctx.cwd, ctx.config).entities;
	}

	private async runAnalysis(
		ctx: Context,
		kind: 'analyze' | 'stats' | 'doc'
	): Promise<number> {
		const entitiesDir = this.resolveEntitiesDir(ctx);
		if (!fs.existsSync(entitiesDir)) {
			printError(`Directory not found: ${entitiesDir}`);
			return 1;
		}

		// App patterns resolve by name in the validators analyzeDomain runs —
		// load them first, or an app-declared `Actor` capability is invisible
		// and every role targeting it is reported as a non-actor. A file the
		// loader could not register is an error-severity issue: the registry is
		// partial, so the analysis is not valid (#667).
		const loaderIssues = patternLoadIssues(await loadAppPatternsForCli(ctx), ctx.cwd);
		const analyzed = await analyzeDomain(entitiesDir, {
			nonEntityDirs: projectLayout(ctx.cwd, ctx.config).nonEntityDirs,
			junctionsDir: junctionsDirFor(ctx.cwd),
			tenancyColumn: TenancyConfigSchema.parse(ctx.config?.tenancy ?? {}).column,
			tablePrefix: TablesConfigSchema.parse(ctx.config?.tables ?? {}).prefix,
			syncMode: projectSyncMode(ctx.config),
		});
		const result =
			loaderIssues.length === 0
				? analyzed
				: { ...analyzed, isValid: false, issues: [...loaderIssues, ...analyzed.issues] };

		let filtered = result;
		if (this.entity) {
			const e = result.entities.find((x) => x.name === this.entity);
			if (!e) {
				printError(`Entity not found: ${this.entity}`);
				return 1;
			}
			filtered = {
				...result,
				entities: [e],
				issues: result.issues.filter((i) => i.entity === this.entity || !i.entity),
			};
		}

		// `--json` is `--format json`. A run in JSON mode prints one payload: the analysis, the statistics, the markdown in
		// one, or, with `--output`, where the document went.
		if (isJsonMode()) {
			const about = { command: 'project inspect', kind, isValid: filtered.isValid };
			const document = kind === 'doc' ? null : kind === 'stats' ? statsPayload(filtered) : analysisPayload(filtered);
			const text = document === null ? formatMarkdown(filtered) : JSON.stringify(document, null, 2);
			if (this.output) {
				fs.writeFileSync(this.output, text);
				printJson({ ...about, output: path.resolve(this.output) });
			} else {
				printJson(document ?? { ...about, markdown: text });
			}
		} else {
			const text =
				kind === 'stats'
					? formatStatsConsole(filtered)
					: kind === 'doc' || this.format === 'markdown'
						? formatMarkdown(filtered)
						: formatConsole(filtered);
			if (this.output) {
				fs.writeFileSync(this.output, text);
				printSuccess(`wrote ${this.output}`);
			} else {
				console.log(text);
			}
		}

		const hasErrors = filtered.issues.some((i) => i.severity === 'error');
		const hasWarnings = filtered.issues.some((i) => i.severity === 'warning');
		if (hasErrors) return 1;
		if (this.strict && hasWarnings) return 1;
		return 0;
	}

	private async runManifest(ctx: Context): Promise<number> {
		const entitiesDir = this.resolveEntitiesDir(ctx);
		if (!fs.existsSync(entitiesDir)) {
			printError(`Directory not found: ${entitiesDir}`);
			return 1;
		}

		// Every definition loads, or there is no manifest: one over the rest would lack an entity without a word. Before the
		// "up to date" too, so a manifest an older version wrote over a partial set isn't vouched for (#671).
		const rejections = definitionSetRejections(ctx, { entitiesDir });
		if (rejections.length > 0) {
			printRejections(rejections);
			return reportPreflightStop('project inspect', rejections);
		}

		if (!this.force) {
			const stale = await isManifestStale(ctx.cwd, entitiesDir);
			if (!stale) {
				if (isJsonMode()) {
					printJson({ command: 'project inspect', kind: 'manifest', status: 'up-to-date' });
				} else {
					printInfo('Manifest is up to date. Use --force to re-scan.');
				}
				return 0;
			}
		}

		// The app patterns are not loaded: they decide what the analysis's validators say, and the manifest holds the
		// entities, the graph and its suggestions, none of which comes from a pattern.
		const analysis = await analyzeDomain(entitiesDir, {
			nonEntityDirs: projectLayout(ctx.cwd, ctx.config).nonEntityDirs,
			junctionsDir: junctionsDirFor(ctx.cwd),
			tenancyColumn: TenancyConfigSchema.parse(ctx.config?.tenancy ?? {}).column,
			tablePrefix: TablesConfigSchema.parse(ctx.config?.tables ?? {}).prefix,
			syncMode: projectSyncMode(ctx.config),
		});
		const transitiveSuggestions = suggestTransitiveRelationships(analysis.graph);
		const existing = readManifest(ctx.cwd);
		const manifest = await buildManifest(
			analysis,
			transitiveSuggestions,
			entitiesDir,
			existing
		);
		writeManifest(ctx.cwd, manifest);

		if (isJsonMode()) {
			printJson({
				command: 'project inspect',
				kind: 'manifest',
				statistics: manifest.statistics,
				suggestions: manifest.suggestions,
			});
			return 0;
		}

		printSuccess(`manifest updated → ${getManifestDir()}/manifest.json`);
		console.log(`  entities:      ${manifest.statistics.totalEntities}`);
		console.log(`  relationships: ${manifest.statistics.totalRelationships}`);
		console.log(`  fields:        ${manifest.statistics.totalFields}`);
		const pending = manifest.suggestions.transitive.filter((s) => s.status === 'pending');
		if (pending.length > 0) {
			printInfo(
				`${pending.length} pending suggestion${pending.length === 1 ? '' : 's'} — run ${theme.system(
					'codegen project inspect --kind suggestions'
				)}`
			);
		}
		return 0;
	}

	private async runSuggestions(ctx: Context): Promise<number> {
		if (this.acceptAll) {
			const n = updateAllSuggestionStatus(ctx.cwd, 'accepted');
			if (isJsonMode()) {
				printJson({ command: 'project inspect', kind: 'suggestions', acceptedAll: n });
				return 0;
			}
			if (n > 0) printSuccess(`accepted ${n} suggestion${n === 1 ? '' : 's'}`);
			else printInfo('No pending suggestions.');
			return 0;
		}
		if (this.skipAll) {
			const n = updateAllSuggestionStatus(ctx.cwd, 'skipped');
			if (isJsonMode()) {
				printJson({ command: 'project inspect', kind: 'suggestions', skippedAll: n });
				return 0;
			}
			if (n > 0) printSuccess(`skipped ${n} suggestion${n === 1 ? '' : 's'}`);
			else printInfo('No pending suggestions.');
			return 0;
		}
		if (this.accept) {
			const ok = updateSuggestionStatus(ctx.cwd, this.accept, 'accepted');
			if (!ok) {
				printError(`Suggestion not found: ${this.accept}`);
				return 1;
			}
			printSuccess(`accepted ${this.accept}`);
			return 0;
		}
		if (this.skip) {
			const ok = updateSuggestionStatus(ctx.cwd, this.skip, 'skipped');
			if (!ok) {
				printError(`Suggestion not found: ${this.skip}`);
				return 1;
			}
			printSuccess(`skipped ${this.skip}`);
			return 0;
		}

		const pending = getPendingSuggestions(ctx.cwd);
		if (isJsonMode()) {
			printJson({ command: 'project inspect', kind: 'suggestions', pending });
			return 0;
		}
		if (pending.length === 0) {
			printInfo('No pending suggestions.');
			return 0;
		}
		console.log(theme.system(`${pending.length} pending suggestions:`));
		for (const s of pending) {
			console.log('');
			console.log(`  ${theme.muted(s.id)}  ${s.source} → ${s.target}  (${s.suggestedName})`);
		}
		return 0;
	}
}

// Local stats console formatter — avoids pulling in src/cli.ts. Keeps the
// legacy look-and-feel for the inspect command.
function formatStatsConsole(result: {
	statistics: {
		totalEntities: number;
		totalFields: number;
		totalRelationships: number;
		averageFieldsPerEntity: number;
		fieldsByType: Record<string, number>;
		relationshipsByType: Record<string, number>;
	};
}): string {
	const lines: string[] = [];
	lines.push('');
	lines.push(theme.system('Domain Statistics'));
	lines.push('');
	lines.push(`   Entities:      ${result.statistics.totalEntities}`);
	lines.push(
		`   Fields:        ${result.statistics.totalFields} (avg ${result.statistics.averageFieldsPerEntity.toFixed(1)}/entity)`
	);
	lines.push(`   Relationships: ${result.statistics.totalRelationships}`);
	lines.push('');
	lines.push('   Field types:');
	for (const [type, count] of Object.entries(result.statistics.fieldsByType).sort(
		(a, b) => b[1] - a[1]
	)) {
		lines.push(`     ${type.padEnd(12)} ${count}`);
	}
	if (result.statistics.totalRelationships > 0) {
		lines.push('');
		lines.push('   Relationship types:');
		for (const [type, count] of Object.entries(result.statistics.relationshipsByType).sort(
			(a, b) => b[1] - a[1]
		)) {
			lines.push(`     ${type.padEnd(12)} ${count}`);
		}
	}
	lines.push('');
	return lines.join('\n');
}


// ---------------------------------------------------------------------------
// ProjectGraphCommand
// ---------------------------------------------------------------------------

export class ProjectGraphCommand extends Command {
	static paths = [['project', 'graph']];
	static usage = Command.Usage({
		description: 'Visualize the entity-relationship graph in a browser',
		examples: [
			['Open interactive graph viewer', 'codegen project graph'],
			['Export graph as JSON', 'codegen project graph --json'],
			['Write graph JSON to file', 'codegen project graph --output graph.json'],
		],
	});

	dir = Option.String({ required: false });
	output = Option.String('--output,-o', { required: false });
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

		const entitiesDir = this.dir
			? path.resolve(ctx.cwd, this.dir)
			: projectLayout(ctx.cwd, ctx.config).entities;

		if (!fs.existsSync(entitiesDir)) {
			printError(`Entity directory not found: ${entitiesDir}`);
			return 1;
		}

		// The one relationships directory — the same one `entity new`, the pre-flight,
		// the barrels and `project surface` read (#915 F5). An explicit <dir> changes
		// the entities root only, never where relationships are looked up.
		const relCandidate = relationshipsDirFor(ctx.cwd);
		const relationshipsDir = fs.existsSync(relCandidate) ? relCandidate : undefined;

		// App patterns resolve by name in the validators analyzeDomain runs —
		// load them first, or an app-declared `Actor` capability is invisible
		// and every role targeting it is reported as a non-actor.
		const loaderIssues = patternLoadIssues(await loadAppPatternsForCli(ctx), ctx.cwd);
		const result = await analyzeDomain(entitiesDir, {
			nonEntityDirs: projectLayout(ctx.cwd, ctx.config).nonEntityDirs,
			relationshipsDir,
			junctionsDir: junctionsDirFor(ctx.cwd),
			tenancyColumn: TenancyConfigSchema.parse(ctx.config?.tenancy ?? {}).column,
			tablePrefix: TablesConfigSchema.parse(ctx.config?.tables ?? {}).prefix,
			syncMode: projectSyncMode(ctx.config),
		});
		const serialized = serializeDomainGraph(result.graph);
		// A definition that doesn't load is missing from the graph. The rest is still drawn, so one bad file doesn't blank
		// the canvas, and the answer says what is wrong with it: every error, and exit 1, as `project inspect` does (#671).
		const errors = [...loaderIssues, ...result.issues.filter((i) => i.severity === 'error')];
		const code = errors.length > 0 ? 1 : 0;

		if (isJsonMode()) {
			printJson({
				command: 'project graph',
				entities: result.entities.length,
				relationshipDefinitions: result.relationshipDefinitions.length,
				edges: result.graph.edges.length,
				graph: serialized,
				errors: errors.map((e) => ({ type: e.type, entity: e.entity, path: e.path, message: e.message })),
			});
			return code;
		}
		for (const e of errors) printError([e.entity ?? e.path, e.message].filter(Boolean).join(': '));

		if (this.output) {
			const outPath = path.resolve(ctx.cwd, this.output);
			fs.writeFileSync(outPath, JSON.stringify(serialized, null, 2));
			printSuccess(`Graph written to ${outPath}`);
			printInfo(`${result.entities.length} entities, ${result.relationshipDefinitions.length} relationships, ${result.graph.edges.length} edges`);
			return code;
		}

		// Write to temp file and provide viewer instructions
		const os = await import('node:os');
		const tmpDir = fs.mkdtempSync(path.join(os.default.tmpdir(), 'codegen-graph-'));
		const graphPath = path.join(tmpDir, 'graph.json');
		fs.writeFileSync(graphPath, JSON.stringify(serialized, null, 2));

		const viewerDir = path.resolve(import.meta.dirname, '..', '..', '..', 'tools', 'schema-graph-viewer');
		const viewerDist = path.join(viewerDir, 'dist', 'index.html');

		if (fs.existsSync(viewerDist)) {
			fs.copyFileSync(graphPath, path.join(viewerDir, 'dist', 'graph.json'));
			printSuccess('Graph exported');
			printInfo(`${result.entities.length} entities, ${result.relationshipDefinitions.length} relationships, ${result.graph.edges.length} edges`);
			printInfo(`Graph JSON: ${graphPath}`);
			printInfo(`Open the viewer: cd ${viewerDir} && npx vite preview`);
		} else {
			printSuccess('Graph exported');
			printInfo(`${result.entities.length} entities, ${result.relationshipDefinitions.length} relationships, ${result.graph.edges.length} edges`);
			printInfo(`Graph JSON: ${graphPath}`);
			printInfo(`To view: cd ${viewerDir} && bun install && bun run dev`);
		}

		return code;
	}
}

// ---------------------------------------------------------------------------
// ProjectSurfaceCommand
// ---------------------------------------------------------------------------

/**
 * A `project surface` failure. Text mode prints it; JSON mode gets `{ command, status: 'error', error }`, never an
 * empty stdout (#669) — Studio's `GET /api/surface` forwards `error` as the 502's detail, so the API tab shows the
 * CLI's own reason (an invalid `api.includes` path is a generation error).
 */
function reportSurfaceError(error: string, failed?: RejectionEntry[]): 1 {
	if (isJsonMode()) {
		printJson({ command: 'project surface', status: 'error', error, ...(failed ? { failed } : {}) });
	} else {
		printError(error);
	}
	return 1;
}

/**
 * `project surface` has no `entity new` pre-flight in front of it, so it runs the same
 * definition-set check itself (#915): an invalid entity, relationship or junction file is named, by file and
 * issue, instead of reaching the loaders' "the pre-flight should have stopped it" invariant. In `--json` the
 * `error` string carries the names (Studio's API tab shows it as the 502 detail) and `failed[]` the structure.
 */
function reportSurfaceRejections(rejections: RunRejection[]): 1 {
	if (!isJsonMode()) {
		printRejections(rejections);
		return 1;
	}
	const { error, failed } = rejectionsPayload(rejections);
	return reportSurfaceError(error, failed);
}

export class ProjectSurfaceCommand extends Command {
	static paths = [['project', 'surface']];
	static usage = Command.Usage({
		description: 'Print the derived backend API surface — every generated method, use case and route, with the YAML that caused it (ADR-046)',
		examples: [
			['Print a table per entity', 'codegen project surface'],
			['One entity only', 'codegen project surface --entity contact'],
			['Machine-readable', 'codegen project surface --json'],
		],
	});

	entity = Option.String('--entity', { required: false });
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

		const entitiesDir = projectLayout(ctx.cwd, ctx.config).entities;
		const stop = surfacePreflight(ctx);
		if (stop !== null) return 'missing' in stop ? reportSurfaceError(stop.missing) : reportSurfaceRejections(stop.rejections);

		let surface: ProjectApiSurface;
		try {
			({ surface } = await loadProjectSurface(ctx, { entitiesDir }));
		} catch (err) {
			return reportSurfaceError(err instanceof Error ? err.message : String(err));
		}

		if (this.entity) {
			const one = surface.entities[this.entity];
			if (!one) {
				return reportSurfaceError(`No entity '${this.entity}' in ${entitiesDir}`);
			}
			surface = { ...surface, entities: { [this.entity]: one } };
		}

		if (isJsonMode()) {
			printJson({ command: 'project surface', entities: Object.keys(surface.entities).length, surface });
			return 0;
		}

		for (const s of Object.values(surface.entities)) printEntitySurface(s);
		for (const w of surface.warnings) printWarning(w);
		for (const u of surface.unmodelled) printInfo(`unmodelled ${u.kind} ${u.name}: ${u.reason}`);
		return 0;
	}
}

function originLabel(origin: EntityApiSurface['service']['methods'][number]['origin']): string {
	switch (origin.from) {
		case 'base':
			return 'base';
		case 'pattern':
			return `pattern ${origin.pattern}`;
		case 'capability':
			return `capability ${origin.capability}`;
		case 'yaml': {
			const at = `${origin.at.doc.kind === 'junction' ? 'junction ' : ''}${origin.at.doc.name}.${origin.at.path.join('.')}`;
			const shadows = (origin.shadows ?? []).map((s) => s.path.join('.'));
			return shadows.length > 0 ? `${at} (shadows ${shadows.join(', ')})` : at;
		}
	}
}

function printEntitySurface(s: EntityApiSurface): void {
	const rows: [string, string, string, string][] = [];
	for (const m of s.repository.methods) {
		rows.push([`${s.repository.className}.${m.name}`, m.kind, '', originLabel(m.origin)]);
	}
	for (const m of s.service.methods) {
		const to = m.delegatesTo ? `→ ${m.delegatesTo.entity}.${m.delegatesTo.method}` : '';
		rows.push([`${s.service.className}.${m.name}`, m.kind, to, originLabel(m.origin)]);
	}
	for (const u of s.useCases) rows.push([u.className, u.kind, `→ ${u.calls.method}`, originLabel(u.origin)]);
	for (const r of s.http.routes) rows.push([`${r.verb} ${r.path}`, 'route', r.handler, originLabel(r.origin)]);

	const widths = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i].length)));
	console.log('');
	console.log(theme.system(s.entity) + theme.muted(`  ${s.repository.baseClass} / ${s.service.baseClass}${s.http.enabled ? '' : '  (http off)'}`));
	for (const r of rows) {
		console.log(`  ${r[0].padEnd(widths[0] ?? 0)}  ${theme.muted(r[1].padEnd(widths[1] ?? 0))}  ${r[2].padEnd(widths[2] ?? 0)}  ${theme.muted(r[3])}`);
	}
}

// ---------------------------------------------------------------------------
// NounModule default export
// ---------------------------------------------------------------------------

const projectNoun: NounModule = {
	name: 'project',
	commandClasses: [
		ProjectInitCommand,
		ProjectScanCommand,
		ProjectConfigCommand,
		ProjectInspectCommand,
		ProjectGraphCommand,
		ProjectSurfaceCommand,
		ProjectUpgradeOpenapiCommand,
		ProjectUpgradeAuthCommand,
		ProjectUpdateCommand,
		ProjectSettingsCommand,
		ProjectAccessCommand,
		ProjectSyncCommand,
	] as CommandClass[],
	summary,
	hints,
};

export default projectNoun;
