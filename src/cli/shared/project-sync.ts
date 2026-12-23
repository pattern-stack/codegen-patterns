/**
 * The CLI side of the sync derivation (SYNC-1): load the project's surface as `project surface` and `project access` do
 * (`loadProjectSurface`), derive its feeds (`src/derived/sync/`), refuse in the pre-flight an entity that cannot have
 * one, and write or remove `<generated>/sync/electric.sql` as an `entity new` / `junction new` post-step.
 */

import path from 'node:path';

import { configOrDefaults } from '../../config/project-config.js';
import { derivePermissionCatalog } from '../../derived/access/index.js';
import {
	deriveProjectFeeds,
	emitsFrontend,
	projectSyncMode,
	syncIssueLine,
	syncIssuesOf,
	type ProjectSync,
	type SyncIssue,
} from '../../derived/sync/index.js';
import { emitElectricSql } from '../../emitters/sync/index.js';
import { isJsonMode } from '../ui/json.js';
import { printError, printInfo, printWarning } from '../ui/output.js';
import type { Context } from './context.js';
import { projectLayout } from './project-layout.js';
import { loadProjectSurface, type ProjectSurfaceDirs } from './project-surface.js';
import type { RunRejection } from './run-rejections.js';

/** The project's feeds, from the surface every whole-set reader loads. */
export async function projectSync(ctx: Context, dirs: ProjectSurfaceDirs = {}): Promise<ProjectSync> {
	const { api, surface } = await loadProjectSurface(ctx, dirs);
	const config = configOrDefaults(ctx.config);
	return deriveProjectFeeds({
		relations: api.relations,
		projectMode: projectSyncMode(ctx.config),
		frontend: emitsFrontend(ctx.config),
		target: config.target,
		tablePrefix: config.tables.prefix,
		behaviorsTimezone: config.behaviors.timezone,
		catalog: derivePermissionCatalog(surface, api.relations.definitions.values()).catalog,
	});
}

/**
 * The entities that cannot have a feed, as run-level rejections: the run stops before anything is written, because the
 * browser would get a collection that never loads. `sourceOf` is an entity's YAML file.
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
	return syncIssuesOf(sync.issues, 'error').map((issue) => ({ file: sourceOf(issue.name), message: `sync: ${issue.message}` }));
}

/** What the post-step reports: printed as lines, and carried as the `sync` key of every `--json` payload. */
export interface SyncStepReport {
	/** The feeds' names (each entity's `plural`). */
	feeds: string[];
	/** `electric.sql`, written (or, on a dry run, planned). Empty when nothing syncs, or when the step failed. */
	files: string[];
	/** An earlier run's `electric.sql`, removed (or planned) because nothing syncs any more. */
	removed: string[];
	/** What generation goes past: a junction that cannot have a feed, a `load:` the browser does not read yet. */
	warnings: SyncIssue[];
	/** Why the step failed (nothing was written or removed), or null. */
	error: string | null;
}

/**
 * The post-step as `entity new` and `junction new` run it. A failure fails the command: a stale `electric.sql` leaves a
 * table unpublished, and a feed over it stops moving without an error anywhere.
 */
export async function runSyncPostStep(
	opts: ProjectSurfaceDirs & { ctx: Context; generatedDir?: string; dryRun?: boolean },
): Promise<{ ok: boolean; report: SyncStepReport }> {
	const { ctx, dryRun = false } = opts;
	const generatedDir = opts.generatedDir ?? projectLayout(ctx.cwd, ctx.config).generated;
	try {
		const sync = await projectSync(ctx, opts);
		// The pre-flight refused these; reaching here with one means it could not derive the set, so refuse now.
		const errors = syncIssuesOf(sync.issues, 'error');
		if (errors.length > 0) throw new Error(`sync: ${errors.map(syncIssueLine).join('\n')}`);
		const warnings = syncIssuesOf(sync.issues, 'warning');
		const { file, removed } = emitElectricSql(sync, generatedDir, { dryRun });
		if (!isJsonMode()) {
			const say = (line: string) => printInfo(dryRun ? `[dry run] ${line}` : line);
			if (file) say(`sync: ${sync.feeds.length} feed${sync.feeds.length === 1 ? '' : 's'}, ${sync.tables.length} tables → ${path.relative(ctx.cwd, file)} (apply it after the migrations)`);
			if (removed) say(`sync: nothing syncs any more, removed ${path.relative(ctx.cwd, removed)}`);
			for (const warning of warnings) printWarning(`sync: ${syncIssueLine(warning)}`);
		}
		return {
			ok: true,
			report: { feeds: sync.feeds.map((f) => f.id), files: file ? [file] : [], removed: removed ? [removed] : [], warnings, error: null },
		};
	} catch (err: unknown) {
		const error = err instanceof Error ? err.message : String(err);
		if (!isJsonMode()) printError(error);
		return { ok: false, report: { feeds: [], files: [], removed: [], warnings: [], error } };
	}
}
