/**
 * `codegen update` (aliased; canonical path `codegen project update`) —
 * re-sync the package-owned files vendored into a consumer project after a
 * `@pattern-stack/codegen` version bump.
 *
 * The package vendors three kinds of file into the consumer tree:
 *   1. Shared runtime closure — base classes, types, constants, the events
 *      protocol, the Zod pipe, EAV helpers, the OpenAPI registry. The
 *      canonical list is `VENDORED_RUNTIME_FILES` (init-scaffold).
 *   2. Installed subsystems' runtime — `runtime/subsystems/<name>/` copied to
 *      `<subsystems-root>/<name>/` at `subsystem install`.
 *   3. Consumer skills — `.claude/skills/` (vendored by `skills install`).
 *
 * After `bun add @pattern-stack/codegen@latest` all three are stale. `update`
 * re-syncs them to the installed package version. It NEVER touches files the
 * consumer owns: `codegen.config.yaml`, `app.module.ts`, `main.ts`,
 * `database.module.ts`, entity YAML, or the generated barrels.
 *
 * Overwrite model: divergent package-owned files are overwritten (the
 * cross-version delta IS a content diff). The safety net is the git-clean
 * gate (refuse when the targets have uncommitted changes unless `--force`)
 * plus `--dry-run`.
 *
 * Known v1 limitation: the tenancy-gated Drizzle schema files
 * (`domain-events.schema.ts`, etc.) are Hygen-owned and skipped by the
 * subsystem copy filter, so `update` does NOT refresh them. If a schema SHAPE
 * changed across versions, re-run `codegen subsystem install <name> --force`
 * for that subsystem: it writes the schema from your config.
 */

import { removeRecorded, writeRecorded } from '../../utils/written-files.js';
import { allLayerRuntimeFiles, patternStackHttpLayer } from '../../targets/http.js';
import { projectWaysIn } from '../../targets/ways-in.js';
import fs from 'node:fs';
import path from 'node:path';
import { Command, Option } from 'clipanion';

import { loadContext, type Context } from '../shared/context.js';
import { checkGitSafety } from '../shared/git-safety.js';
import { trackWrites, type OutputGuard } from '../shared/output-guard.js';
import {
	vendoredRuntimeFiles,
	type OptionalRuntime,
	otherWiringVendoredFiles,
	VENDORED_RUNTIME_FILES,
	loadRuntimeFile,
	runtimeRoot,
} from '../shared/init-scaffold.js';
import { configOrDefaults } from '../../config/project-config.js';
import { targetWiring } from '../../targets/apps.js';
import { copyRuntime } from '../shared/runtime-copier.js';
import { projectLayout } from '../shared/project-layout.js';
import { reportSurfaceRejections, surfacePreflight } from '../shared/project-surface.js';
import { connectsOf } from '../shared/pattern-stack-composition.js';
import { syncLayerOf } from '../shared/sync-layer.js';
import {
	CONNECTIONS_AUTH_MODULE_FILE,
	configuredSubsystemNames,
	detectInstalledSubsystems,
	type InstalledSubsystem,
	type SubsystemName,
} from '../shared/subsystem-detect.js';
import { writtenByTemplate } from '../shared/templated-schemas.js';
import { resolveRuntimeMode, type RuntimeMode } from '../shared/runtime-import.js';
import { INSTALL_FILE_FILTER } from '../shared/pattern-stack-subsystems.js';
import { rowFor } from '../../utils/keyed-row.js';
import { backendFileFilter, subsystemSource } from './subsystem.js';
import { runSkillsInstall } from './skills.js';

import { theme } from '../ui/theme.js';
import { icons } from '../ui/icons.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';

// Subsystems whose install does NOT lay down a `runtime/subsystems/<name>/`
// tree at `<subsystems-root>/<name>/`, so the runtime re-sync skips them.
// `openapi-config` is config-only (registry vendored via VENDORED_RUNTIME_FILES);
// `auth-integrations` is vendored from examples/ into a modules/ dir.
const NON_RUNTIME_SUBSYSTEMS = new Set(['openapi-config', 'auth-integrations']);

type ChangeAction = 'created' | 'updated' | 'unchanged' | 'removed';

interface FileChange {
	path: string;
	action: ChangeAction;
}

// ---------------------------------------------------------------------------
// 1. shared vendored runtime closure
// ---------------------------------------------------------------------------

/**
 * Classify (and optionally write) every file of the vendored closure (`vendoredRuntimeFiles`) against
 * the consumer tree. Returns the per-file change list (relative paths).
 */
export function syncVendoredRuntime(ctx: Context, write: boolean): FileChange[] {
	const changes: FileChange[] = [];
	const { shared } = projectLayout(ctx.cwd, ctx.config);
	// Under `wiring: pattern-stack`, the closure without the files that import `@nestjs/*` (PW-4).
	const wiring = targetWiring(configOrDefaults(ctx.config).target);
	// H-1b: and the target's HTTP layer's runtime files (its `HTTP_LAYERS` row).
	const httpLayer = patternStackHttpLayer(configOrDefaults(ctx.config).target);
	// ADR-051, SYNC-2, AUTH-2: and each way in's (its `WAYS_IN` row), the feeds', when an entity syncs, and the connect
	// routes', when the app connects a provider.
	const layers: OptionalRuntime = {
		waysIn: projectWaysIn(configOrDefaults(ctx.config)),
		sync: syncLayerOf(ctx),
		connect: connectsOf(ctx)?.layer ?? null,
	};
	for (const v of vendoredRuntimeFiles(wiring, httpLayer, layers)) {
		const dest = path.join(shared, v.target);
		const content = loadRuntimeFile(v.runtime);
		const existing = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf-8') : null;

		let action: ChangeAction;
		if (existing === null) action = 'created';
		else if (existing === content) action = 'unchanged';
		else action = 'updated';

		if (write && action !== 'unchanged') {
			fs.mkdirSync(path.dirname(dest), { recursive: true });
			writeRecorded(dest, content, 'utf-8');
		}
		changes.push({ path: rel(ctx.cwd, dest), action });
	}
	// A file only another wiring vendors (a Nest file left from an earlier init imports `@nestjs/*`, which a
	// pattern-stack project no longer has) is removed (PW-4), and so is another HTTP layer's runtime (H-1b: an
	// `http: hono` project switched to `none` may no longer have the package it imports).
	for (const v of otherWiringVendoredFiles(wiring, httpLayer, layers)) {
		const dest = path.join(shared, v.target);
		if (!fs.existsSync(dest)) continue;
		if (write) removeRecorded(dest);
		changes.push({ path: rel(ctx.cwd, dest), action: 'removed' });
	}
	return changes;
}

// ---------------------------------------------------------------------------
// 2. installed subsystems' runtime
// ---------------------------------------------------------------------------

interface SubsystemSyncResult {
	name: string;
	changes: FileChange[];
	/** Absolute paths of the files this run writes or finds current. */
	planned: string[];
	/** Files in the app that the package ships for this subsystem and the app's wiring leaves out. */
	unused: string[];
	skippedReason?: string;
}

async function syncSubsystemRuntime(
	ctx: Context,
	inst: InstalledSubsystem,
	write: boolean,
	installed: readonly SubsystemName[],
): Promise<SubsystemSyncResult> {
	const nothing = { name: inst.name, changes: [], planned: [], unused: [] };
	if (NON_RUNTIME_SUBSYSTEMS.has(inst.name)) {
		return { ...nothing, skippedReason: 'config-only / vendored elsewhere' };
	}

	const source = subsystemSource(inst.name);
	if (!fs.existsSync(source)) {
		return { ...nothing, skippedReason: 'no runtime source in package' };
	}

	// Match `subsystem install` dep placement: deps land at
	// resolve(<subsystems-root>, '..') i.e. the parent of the subsystems dir.
	const subsystemsRoot = path.dirname(inst.path);
	const shipped = backendFileFilter(inst.backend, inst.name);
	const wiring = targetWiring(configOrDefaults(ctx.config).target);
	const result = await copyRuntime({
		sourceDir: source,
		targetDir: inst.path,
		filter: rowFor('target.wiring', INSTALL_FILE_FILTER, wiring)(inst.name, shipped),
		resolveDeps: true,
		runtimeRoot: runtimeRoot(),
		depsTargetRoot: path.resolve(subsystemsRoot, '..'),
		dryRun: !write,
		keepDependency: writtenByTemplate(installed),
		// Write every file of the installed subsystem (new ones too: the
		// refreshed index.ts may import a file the old version lacked); refresh
		// only already-installed dependencies outside its folder. copyRuntime
		// classifies accurately in dry-run too, so this report is correct
		// either way.
		refreshInstalled: true,
	});

	// What the wiring's filter leaves out of the backend's files, where the app has it all the same.
	const everyWiring = await copyRuntime({ sourceDir: source, targetDir: inst.path, filter: shipped, dryRun: true });
	const unused = everyWiring.planned.filter((p) => !result.planned.includes(p) && fs.existsSync(p));

	const changes: FileChange[] = [];
	for (const p of result.written) changes.push({ path: rel(ctx.cwd, p), action: 'created' });
	for (const p of result.updated) changes.push({ path: rel(ctx.cwd, p), action: 'updated' });
	for (const p of result.unchanged) changes.push({ path: rel(ctx.cwd, p), action: 'unchanged' });
	return { name: inst.name, changes, planned: result.planned, unused };
}

/** The last step: `entity new` refuses to write over uncommitted changes, which the steps before it made. */
const THEN_GENERATE = 'Then commit (under git, `entity new` is refused over uncommitted changes) and run `codegen entity new --all`.';

/** What else a Nest app moved to another wiring still has that imports the unused files, and what to do about it. */
function nestLeftovers(ctx: Context): string[] {
	const layout = projectLayout(ctx.cwd, ctx.config);
	const lines: string[] = [];
	const barrel = path.join(layout.generated, 'subsystems.ts');
	if (fs.existsSync(barrel)) {
		lines.push(`${rel(ctx.cwd, barrel)} is the Nest app's subsystem barrel, which this wiring no longer writes: delete it too.`);
	}
	const starter = path.join(layout.modules, 'connections', CONNECTIONS_AUTH_MODULE_FILE);
	if (fs.existsSync(starter)) {
		lines.push(
			"The connections starter is still the Nest one. `codegen subsystem install auth-integrations --force` writes this wiring's, " +
				'over your edits to its files and `connection.yaml` (commit first). Then delete ' +
				`${rel(ctx.cwd, starter)}.`,
		);
	}
	if (lines.length > 0) lines.push(THEN_GENERATE);
	return lines;
}

function rel(cwd: string, abs: string): string {
	return path.relative(cwd, abs) || abs;
}

// ---------------------------------------------------------------------------
// 3. by `runtime:` mode
// ---------------------------------------------------------------------------

/**
 * The files under `<shared>` that this package ships as runtime to vendor: in a package app they are copies, from an
 * earlier `update` or from its vendored days. Found by path.
 */
function runtimeCopies(ctx: Context): string[] {
	const { shared, subsystems } = projectLayout(ctx.cwd, ctx.config);
	const source = path.join(runtimeRoot(), 'subsystems');
	const subsystemFiles = fs
		.readdirSync(source, { recursive: true, encoding: 'utf-8' })
		// A file of a subsystem's folder. `generated/` is codegen's to write, not a copy.
		.filter((f) => f.endsWith('.ts') && f.includes(path.sep) && !f.split(path.sep).includes('generated'))
		.map((f) => path.join(subsystems, f));
	const candidates = [...VENDORED_RUNTIME_FILES.map((v) => path.join(shared, v.target)), ...subsystemFiles];
	return [...new Set(candidates.filter((f) => fs.existsSync(f)))].map((f) => rel(ctx.cwd, f)).sort();
}

/** What a package app still has of the runtime it vendored. */
interface Leftovers {
	/** Copies of the package's runtime files, by path. */
	copies: string[];
	/** Subsystems that have a folder but aren't in `subsystems.install`, where a package app's are listed. */
	notInstalled: string[];
}

async function packageLeftovers(ctx: Context): Promise<Leftovers> {
	const { subsystems } = projectLayout(ctx.cwd, ctx.config);
	const listed: string[] = configuredSubsystemNames(ctx.config);
	// The vendored scan knows an install by its folder.
	const notInstalled = (await detectInstalledSubsystems(ctx))
		.filter((s) => s.path.startsWith(subsystems + path.sep) && !listed.includes(s.name))
		.map((s) => s.name);
	return { copies: runtimeCopies(ctx), notInstalled };
}

/** Whether the connections starter still imports a vendored subsystem. */
function starterImportsVendored(ctx: Context): boolean {
	const dir = path.join(projectLayout(ctx.cwd, ctx.config).modules, 'connections');
	if (!fs.existsSync(dir)) return false;
	return fs
		.readdirSync(dir, { recursive: true, encoding: 'utf-8' })
		.some((f) => f.endsWith('.ts') && /['"][^'"]*shared\/subsystems\//.test(fs.readFileSync(path.join(dir, f), 'utf-8')));
}

/** How many copies are printed by name before the rest are counted; `--json` has them all. */
const NAMED_COPIES = 10;

/** What to say about the copies a package app has, and what to do with them. */
function printLeftovers(ctx: Context, { copies, notInstalled }: Leftovers): void {
	const { shared, subsystems } = projectLayout(ctx.cwd, ctx.config);
	console.log('');
	// First: once the folders are gone nothing says the app had these.
	if (notInstalled.length > 0) {
		printWarning(
			`Subsystems with a folder under ${rel(ctx.cwd, subsystems)} that aren't in \`subsystems.install\`, so \`entity new\` ` +
				'leaves their modules and tables out. Before you delete anything, run:',
		);
		for (const name of notInstalled) console.warn(`    codegen subsystem install ${name}`);
	}
	printWarning(
		'These are copies of runtime this app now reads from the package, and an import that lands on one gets a second ' +
			'copy, of who is asking too. Delete them once nothing imports them: type-check (`tsc --noEmit`) after deleting to see.',
	);
	if (copies.length > NAMED_COPIES) {
		console.warn(`  ${copies.length} files under ${rel(ctx.cwd, shared)}, the first ten:`);
	}
	for (const p of copies.slice(0, NAMED_COPIES)) console.warn(`    ${theme.muted(icons.dash)} ${p}`);
	for (const dir of fs.existsSync(subsystems) ? fs.readdirSync(subsystems) : []) {
		const generated = path.join(subsystems, dir, 'generated');
		if (fs.existsSync(generated)) {
			printWarning(`${rel(ctx.cwd, generated)} was written by codegen for the vendored runtime and imports them: delete it too.`);
		}
	}
	printWarning(
		'An import of one belongs on the package, `@pattern-stack/codegen/runtime/<the same file>` ' +
			"(`runtime/http/pagination` for `http/page`); a subsystem's folder is " +
			'`@pattern-stack/codegen/runtime/subsystems/<name>/index` (`<name>/core` under pattern-stack; `jobTriggers` is in ' +
			"`bridge`'s, and `TypedEventBus` in `<generated>/events/bus`); for `openapi/`, `codegen project upgrade-openapi` " +
			'repoints `main.ts` and `app.module.ts`.',
	);
	if (starterImportsVendored(ctx)) {
		printWarning(
			'The connections starter still imports a vendored subsystem: `codegen subsystem install auth-integrations --force` ' +
				'writes it again, over your edits to its files and `connection.yaml` (commit first).',
		);
	}
	printWarning(THEN_GENERATE);
}

/** What `update` does about the runtime, by the `runtime:` mode. */
interface RuntimeSync {
	/** The subsystems whose folders it writes. */
	installed(ctx: Context): Promise<InstalledSubsystem[]>;
	/** The shared runtime it writes and removes. */
	shared(ctx: Context, write: boolean): FileChange[];
	/** What the app has left of a vendored runtime, or null where its runtime is vendored. */
	leftovers(ctx: Context): Promise<Leftovers | null>;
}

const RUNTIME_SYNC: Readonly<Record<RuntimeMode, RuntimeSync>> = {
	vendored: { installed: detectInstalledSubsystems, shared: syncVendoredRuntime, leftovers: async () => null },
	// The runtime comes from the package: nothing under `<shared>` is written, changed or removed.
	package: { installed: async () => [], shared: () => [], leftovers: packageLeftovers },
};

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

export class ProjectUpdateCommand extends Command {
	static paths = [['project', 'update']];
	static usage = Command.Usage({
		description:
			'Re-sync vendored runtime, installed subsystems, and consumer skills to the installed package version',
		examples: [
			['Re-sync everything after a package bump', 'codegen update'],
			['Preview without writing', 'codegen update --dry-run'],
			['Overwrite even with uncommitted changes', 'codegen update --force'],
			['Skip the skills re-sync', 'codegen update --skip-skills'],
		],
	});

	dryRun = Option.Boolean('--dry-run', false);
	force = Option.Boolean('--force', false);
	skipSkills = Option.Boolean('--skip-skills', false);
	skipSubsystems = Option.Boolean('--skip-subsystems', false);
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	private written: OutputGuard | null = null;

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
		const ctx = await loadContext({
			cwd: this.cwd,
			configPath: this.configPath,
			json: this.json,
			skipDetection: true,
		});

		this.written = trackWrites(ctx);

		if (!ctx.isInitialized) {
			if (isJsonMode()) {
				printJson({ command: 'project update', status: 'not-initialized' });
			} else {
				printWarning('project is not initialized — run `codegen init` first');
			}
			return 1;
		}

		// A project with no entities directory has nothing to refuse, and updates.
		const stop = surfacePreflight(ctx);
		if (stop !== null && 'rejections' in stop) return reportSurfaceRejections('project update', stop.rejections);

		const mode = resolveRuntimeMode(ctx.config);
		const runtime = rowFor('runtime mode', RUNTIME_SYNC, mode);
		const installed = this.skipSubsystems ? [] : await runtime.installed(ctx);

		// --- Git gate (classify dry first; never mix update writes with WIP) ---
		if (!this.dryRun && !this.force) {
			const vendoredDry = runtime.shared(ctx, false);
			const vendoredDirtyCandidates = vendoredDry
				.filter((c) => c.action === 'updated' || c.action === 'removed')
				.map((c) => path.join(ctx.cwd, c.path));
			const skillDirtyCandidates = this.skipSkills
				? []
				: (runSkillsInstall({ cwd: ctx.cwd, dryRun: true }).report?.updated.map((e) => e.dest) ??
					[]);
			const subsystemDirs = installed
				.filter((i) => !NON_RUNTIME_SUBSYSTEMS.has(i.name))
				.map((i) => i.path);

			const gate = checkGitSafety(
				[...vendoredDirtyCandidates, ...skillDirtyCandidates, ...subsystemDirs],
				ctx.cwd,
			);
			if (gate.problem) {
				if (isJsonMode()) printJson({ command: 'project update', status: 'error', error: gate.problem });
				else printError(gate.problem);
				return 1;
			}
			if (gate.inRepo && !gate.clean) {
				if (isJsonMode()) {
					printJson({
						command: 'project update',
						status: 'dirty-tree',
						dirty: gate.dirty,
					});
				} else {
					printWarning(
						`Uncommitted changes in ${gate.dirty.length} file(s) that update would overwrite. Commit them or pass --force.`,
					);
					for (const d of gate.dirty.slice(0, 10)) {
						console.log(`  ${theme.muted(icons.dash)} ${d}`);
					}
				}
				return 1;
			}
		}

		const write = !this.dryRun;

		// --- 1. shared vendored runtime ---
		const vendored = runtime.shared(ctx, write);
		const left = await runtime.leftovers(ctx);

		// --- 2. installed subsystems ---
		const subsystemResults: SubsystemSyncResult[] = [];
		for (const inst of installed) {
			subsystemResults.push(await syncSubsystemRuntime(ctx, inst, write, installed.map((i) => i.name)));
		}
		// A file one subsystem leaves out, another may bring as its dependency.
		const written = new Set(subsystemResults.flatMap((s) => s.planned));
		for (const s of subsystemResults) s.unused = s.unused.filter((p) => !written.has(p)).map((p) => rel(ctx.cwd, p)).sort();
		const unused = subsystemResults.flatMap((s) => s.unused);

		// --- 3. consumer skills ---
		const skills = this.skipSkills
			? null
			: runSkillsInstall({ cwd: ctx.cwd, dryRun: this.dryRun });

		// --- Report ---
		const tally = (changes: FileChange[]) => ({
			created: changes.filter((c) => c.action === 'created').length,
			updated: changes.filter((c) => c.action === 'updated').length,
			unchanged: changes.filter((c) => c.action === 'unchanged').length,
			removed: changes.filter((c) => c.action === 'removed').length,
		});

		if (isJsonMode()) {
			printJson({
				command: 'project update',
				dryRun: this.dryRun,
				...(left ? { mode, unused: left.copies, notInstalled: left.notInstalled } : {}),
				runtime: vendored,
				subsystems: subsystemResults.map((s) => ({
					name: s.name,
					skipped: s.skippedReason ?? null,
					unused: s.unused,
					...tally(s.changes),
				})),
				skills:
					skills && skills.report
						? {
								created: skills.report.created.length,
								updated: skills.report.updated.length,
								unchanged: skills.report.unchanged.length,
							}
						: null,
			});
			return 0;
		}

		printInfo(`Updating ${ctx.cwd} to the installed @pattern-stack/codegen version`);
		console.log('');

		// Runtime
		if (left) {
			const { shared } = projectLayout(ctx.cwd, ctx.config);
			printInfo(`The runtime comes from the package (\`runtime: ${mode}\`): nothing to update under ${rel(ctx.cwd, shared)}.`);
		}
		renderSection('shared runtime', vendored);

		// Subsystems
		for (const s of subsystemResults) {
			if (s.skippedReason) {
				console.log(
					`  ${theme.muted(icons.dash)} ${theme.muted(`subsystem ${s.name} skipped (${s.skippedReason})`)}`,
				);
				continue;
			}
			renderSection(`subsystem ${s.name}`, s.changes);
		}

		// Skills
		if (skills?.report) {
			renderSection(
				'skills',
				[
					...skills.report.created.map((e) => ({ path: e.relPath, action: 'created' as const })),
					...skills.report.updated.map((e) => ({ path: e.relPath, action: 'updated' as const })),
					...skills.report.unchanged.map((e) => ({
						path: e.relPath,
						action: 'unchanged' as const,
					})),
				],
			);
		} else if (this.skipSkills) {
			console.log(`  ${theme.muted(icons.dash)} ${theme.muted('skills skipped (--skip-skills)')}`);
		}

		if (unused.length > 0) {
			console.log('');
			printWarning(
				"This app's wiring doesn't use these files. Delete them once nothing imports them: type-check (`tsc --noEmit`) after deleting to see.",
			);
			for (const p of unused) console.warn(`    ${theme.muted(icons.dash)} ${p}`);
			for (const line of nestLeftovers(ctx)) printWarning(line);
		}

		if (left && left.copies.length > 0) printLeftovers(ctx, left);

		console.log('');
		if (this.dryRun) {
			printWarning('dry-run — no files written');
			return 0;
		}
		printSuccess('update complete');
		if (left) return 0;
		printInfo(
			'Schema shape changes are NOT re-synced — if a subsystem schema changed across versions, run `codegen subsystem install <name> --force`: ' +
				"it writes over that subsystem's runtime files and its schema file, from your config, and keeps the config block (commit first).",
		);
		return 0;
	}
}

function renderSection(label: string, changes: FileChange[]): void {
	const created = changes.filter((c) => c.action === 'created');
	const updated = changes.filter((c) => c.action === 'updated');
	const unchanged = changes.filter((c) => c.action === 'unchanged');
	const removed = changes.filter((c) => c.action === 'removed');

	if (created.length === 0 && updated.length === 0 && unchanged.length === 0 && removed.length === 0) return;

	const head =
		created.length + updated.length + removed.length === 0
			? theme.muted(`${label} — up to date (${unchanged.length})`)
			: `${theme.system(label)} — ${created.length} new, ${updated.length} updated` +
				(removed.length > 0 ? `, ${removed.length} removed (Nest-only, wiring: pattern-stack)` : '');
	console.log(`  ${head}`);
	for (const c of [...created, ...updated, ...removed]) {
		console.log(`    ${theme.success(icons.check)} ${theme.muted(c.action.padEnd(8))} ${c.path}`);
	}
}
