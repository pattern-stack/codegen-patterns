/**
 * The CLI side of the sync derivation (SYNC-1): load the project's surface as `project surface` and `project access` do
 * (`loadProjectSurface`), derive its feeds (`src/derived/sync/`), refuse in the pre-flight an entity that cannot have
 * one, and write or remove `<generated>/sync/electric.sql` as an `entity new` / `junction new` post-step.
 */

import { removeRecorded } from '../../utils/written-files.js';
import fs from 'node:fs';
import path from 'node:path';

import { configFileStates, configOrDefaults } from '../../config/project-config.js';
import {
	deriveProjectFeeds,
	emitsFrontend,
	projectSyncMode,
	syncIssueLine,
	syncIssuesOf,
	type ProjectSync,
	type SyncIssue,
} from '../../derived/sync/index.js';
import { customFieldsRead } from '../../emitters/custom-fields-read.js';
import { ELECTRIC_SQL_FILE, emitElectricSql } from '../../emitters/sync/index.js';
import { SYNC_RENDERERS, SYNC_ROUTE_FILES } from '../../emitters/sync/routes.js';
import { SYNC_LAYERS } from '../../targets/sync.js';
import { CODEGEN_BANNER, generating, isCodegenBanner, writeGeneratedFileIfChanged } from '../../utils/generated-file.js';
import { printInfo, printWarning } from '../ui/output.js';
import type { Context } from './context.js';
import { projectLayout } from './project-layout.js';
import { loadProjectSurface, type ProjectSurfaceDirs } from './project-surface.js';
import { projectSettings } from './project-settings.js';
import type { RunRejection } from './run-rejections.js';
import { resolveRuntimeMode, runtimeImport } from './runtime-import.js';
import { syncHttpOf } from './sync-layer.js';
import { vendorLayerRuntime } from './layer-runtime.js';

/** The project's feeds, from the surface every whole-set reader loads. */
export async function projectSync(ctx: Context, dirs: ProjectSurfaceDirs = {}): Promise<ProjectSync> {
	return syncOf(ctx, await loadProjectSurface(ctx, dirs));
}

type LoadedSurface = Awaited<ReturnType<typeof loadProjectSurface>>;

/** The feeds of a surface that is loaded already. */
export function syncOf(ctx: Context, { api }: LoadedSurface): ProjectSync {
	const config = configOrDefaults(ctx.config);
	return deriveProjectFeeds({
		relations: api.relations,
		projectMode: projectSyncMode(ctx.config),
		frontend: emitsFrontend(ctx.config),
		target: config.target,
		tablePrefix: config.tables.prefix,
		behaviorsTimezone: config.behaviors.timezone,
	});
}

/**
 * The entities that cannot have a feed, and the links whose feed would have an entity's name, as run-level rejections: the
 * run stops before anything is written, because the browser would get a collection that never loads, or another's rows.
 * `sourceOf` is an entity's YAML file. An issue about a junction has none here, so its line names the junction.
 *
 * Only for a set every other pre-flight check passed. A set whose surface cannot be derived has a cause of its own,
 * which the access and sync post-steps report by name, so nothing is refused here for it.
 */
export async function syncRejections(ctx: Context, sourceOf: (entity: string) => string | null): Promise<RunRejection[]> {
	let sync: ProjectSync;
	try {
		sync = await projectSync(ctx);
	} catch {
		return [];
	}
	return syncIssuesOf(sync.issues, 'error').map((issue) => {
		const file = issue.on === 'entity' ? sourceOf(issue.name) : null;
		return { file, message: `sync: ${file === null ? syncIssueLine(issue) : issue.message}` };
	});
}

/** What the post-step reports: printed as lines, and carried as the `sync` key of every `--json` payload. */
export interface SyncStepReport {
	/** The feeds' names (each entity's `plural`). */
	feeds: string[];
	/**
	 * `electric.sql`, the feeds and their routes (SYNC-2), and the runtime files they need in a vendored project: written (or,
	 * on a dry run, planned). Empty when nothing syncs.
	 */
	files: string[];
	/** An earlier run's, removed (or planned) because nothing syncs any more, or another target serves the feeds. */
	removed: string[];
	/** What generation goes past: a junction only one of whose entities has a feed, a `load:` the browser does not read yet. */
	warnings: SyncIssue[];
}

/**
 * What the step says about which rows leave the app live, because a feed is a way in of its own: it runs no use case,
 * controller or guard. Those the project's default asks for are named apart: nobody wrote `sync:` on them.
 */
function feedLines(ctx: Context, sync: ProjectSync): string[] {
	const named = (declared: boolean) => sync.feeds.filter((f) => f.declared === declared).map((f) => f.id).join(', ');
	const [own, byDefault] = [named(true), named(false)];
	// A project with a browser that says nothing of sync, on an entity or for all: it may have meant every one of them.
	const silent = sync.feeds.length === 0 && emitsFrontend(ctx.config) && ctx.configPath !== null && !configFileStates(ctx.configPath, ['frontend', 'sync', 'mode']) && !sync.anyDeclared;
	return [
		...(own ? [`sync: live feeds: ${own}`] : []),
		...(byDefault ? [`sync: live feeds, by the project's default: ${byDefault}. 'sync: api' on an entity keeps it out, and its links with it`] : []),
		...(silent ? ["sync: no live feeds. To stream every entity's rows to the browser, write in codegen.config.yaml: frontend: { sync: { mode: electric } }"] : []),
	];
}

/**
 * The feeds' own files (SYNC-2), by the target's row of `SYNC_RENDERERS`: written when the project serves feeds, and what an
 * earlier run or another target left removed. In a vendored project the runtime files they import come with them.
 */
function emitFeedRoutes(
	ctx: Context,
	sync: ProjectSync,
	{ definitions }: LoadedSurface['api']['relations'],
	generatedDir: string,
	{ entitiesDir, dryRun = false }: { entitiesDir?: string; dryRun?: boolean },
): { files: string[]; removed: string[] } {
	const http = syncHttpOf(ctx, { entitiesDir });
	const mode = resolveRuntimeMode(ctx.config);
	const at = (name: string) => path.join(generatedDir, 'sync', name);
	const modulesImport = path.relative(path.join(generatedDir, 'sync'), projectLayout(ctx.cwd, ctx.config).modules).split(path.sep).join('/');
	const files: string[] = [];
	if (http !== null) {
		const input = {
			banner: CODEGEN_BANNER,
			feeds: sync.feeds,
			customFieldsOf: (entity: string) => customFieldsRead(definitions.get(entity)!.entity, modulesImport),
			feedsImport: runtimeImport(mode, 'sync/open-feed'),
			routesImport: runtimeImport(mode, SYNC_LAYERS[http].runtimeModule),
			settingsImport: runtimeImport(mode, 'settings'),
			settings: projectSettings(ctx).filter((s) => s.group === 'sync' || SYNC_LAYERS[http].settings.some(({ env }) => env === s.env)),
		};
		for (const [name, render] of Object.entries(SYNC_RENDERERS[http])) {
			const content = render(input);
			if (!dryRun) writeGeneratedFileIfChanged(at(name), content);
			files.push(at(name));
		}
	}
	const stale = SYNC_ROUTE_FILES.map(at).filter(
		(f) => !files.includes(f) && fs.existsSync(f) && isCodegenBanner(fs.readFileSync(f, 'utf8').split('\n', 1)[0] ?? ''),
	);
	if (!dryRun) for (const f of stale) generating(f, () => removeRecorded(f));
	const vendored = http !== null && mode === 'vendored' ? vendorLayerRuntime(ctx, SYNC_LAYERS[http], dryRun).map((f) => f.path) : [];
	return { files: [...files, ...vendored], removed: stale };
}

export interface RegenerateSyncResult {
	sync: ProjectSync;
	report: SyncStepReport;
}

/**
 * Write (or, on a dry run, plan) `electric.sql` and the feeds' own files, and remove what an earlier run left. Throws
 * with the reason: a stale `electric.sql` leaves a table unpublished, and a feed over it stops moving without an error
 * anywhere.
 */
export async function regenerateSync(
	opts: ProjectSurfaceDirs & { ctx: Context; generatedDir?: string; dryRun?: boolean },
): Promise<RegenerateSyncResult> {
	const { ctx, dryRun = false } = opts;
	const generatedDir = opts.generatedDir ?? projectLayout(ctx.cwd, ctx.config).generated;
	const surface = await loadProjectSurface(ctx, opts);
	const sync = syncOf(ctx, surface);
	// `syncRejections` refused these; reaching here with one means it could not derive the set, so refuse now.
	const errors = syncIssuesOf(sync.issues, 'error');
	if (errors.length > 0) throw new Error(`sync: ${errors.map(syncIssueLine).join('\n')}`);
	const { file, removed } = emitElectricSql(sync, generatedDir, { dryRun });
	const routes = emitFeedRoutes(ctx, sync, surface.api.relations, generatedDir, opts);
	return {
		sync,
		report: {
			feeds: sync.feeds.map((f) => f.id),
			files: [...(file ? [file] : []), ...routes.files],
			removed: [...(removed ? [removed] : []), ...routes.removed],
			warnings: syncIssuesOf(sync.issues, 'warning'),
		},
	};
}

/** The step's lines (text mode): what was written and removed, the feeds, and the warnings. */
export function printSyncStep(ctx: Context, { sync, report }: RegenerateSyncResult, { dryRun = false } = {}): void {
	const say = (line: string) => printInfo(dryRun ? `[dry run] ${line}` : line);
	const shown = (f: string) => path.relative(ctx.cwd, f);
	const isSql = (f: string) => path.basename(f) === path.basename(ELECTRIC_SQL_FILE);
	for (const f of report.files.filter(isSql)) {
		say(`sync: ${sync.feeds.length} feed${sync.feeds.length === 1 ? '' : 's'}, ${sync.tables.length} tables → ${shown(f)} (apply it after the migrations)`);
	}
	for (const line of feedLines(ctx, sync)) say(line);
	for (const f of report.removed.filter(isSql)) {
		say(`sync: nothing syncs any more, removed ${shown(f)}`);
		printWarning("sync: a database it was applied to still publishes those tables, and Electric's login may still read them. For the statements that end it: codegen project sync --check --database-url <url>");
	}
	for (const f of report.files.filter((f) => !isSql(f))) say(`sync: ${shown(f)}`);
	for (const f of report.removed.filter((f) => !isSql(f))) say(`sync: removed ${shown(f)}`);
	for (const warning of report.warnings) printWarning(`sync: ${syncIssueLine(warning)}`);
}
