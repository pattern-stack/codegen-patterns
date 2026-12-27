/**
 * The project's derived API surface, loaded the one way every whole-set reader loads it (ADR-046): `codegen project
 * surface`, `codegen project access`, the `entity new` / `junction new` access post-step and the access golden all
 * call `loadProjectSurface`, so what Studio's API tab shows and what the permissions are derived from cannot differ.
 *
 * `surfacePreflight` is the check a command with no `entity new` in front of it runs first: the entities directory
 * exists, and every definition validates.
 */

import fs from 'node:fs';

import { junctionsDirFor, relationshipsDirFor } from '../../config/junctions-dir.js';
import { deriveProjectApiSurface, loadProjectApiContext, type ProjectApiContext } from '../../derived/api/project.js';
import type { ProjectApiSurface } from '../../derived/api/types.js';
import type { RelationsConfigInput } from '../../emitters/relations/load-context.js';
import type { Context } from './context.js';
import { definitionSetRejections } from './entity-render.js';
import { loadAppPatternsForCli } from './pattern-globs.js';
import { projectLayout } from './project-layout.js';
import { isJsonMode, printJson } from '../ui/json.js';
import { printRejections, rejectionEntry, type RejectionEntry, type RunRejection } from './run-rejections.js';

export interface ProjectSurfaceDirs {
	/** Absolute path to the entities directory. Defaults to the project layout's. */
	entitiesDir?: string;
	/** Absolute path to the junctions directory. Defaults to `<cwd>/junctions`. */
	junctionsDir?: string;
}

/** Why a whole-set read cannot start: no entities directory, or definitions that do not validate. */
export type SurfacePreflightStop = { missing: string } | { rejections: RunRejection[] };

export function surfacePreflight(ctx: Context): SurfacePreflightStop | null {
	const entitiesDir = projectLayout(ctx.cwd, ctx.config).entities;
	if (!fs.existsSync(entitiesDir)) return { missing: `Entity directory not found: ${entitiesDir}` };
	const rejections = definitionSetRejections(ctx);
	return rejections.length > 0 ? { rejections } : null;
}

/** Rejections as one error string and their structure: what a JSON payload carries for them. */
export function rejectionsPayload(rejections: readonly RunRejection[]): { error: string; failed: RejectionEntry[] } {
	const failed = rejections.map(rejectionEntry);
	const error = failed
		.map((f) => [`${f.name ?? 'definition'} — ${f.message}`, ...f.details.map((d) => `   • ${d}`)].join('\n'))
		.join('\n');
	return { error, failed };
}

/**
 * A command with no `entity new` pre-flight in front of it refusing the definition set: each file and issue is named,
 * and `--json` gets one document, whose `error` string carries the names (Studio's API tab shows it as the 502 detail)
 * and `failed[]` the structure.
 */
export function reportSurfaceRejections(command: string, rejections: RunRejection[]): 1 {
	if (isJsonMode()) printJson({ command, status: 'error', ...rejectionsPayload(rejections) });
	else printRejections(rejections);
	return 1;
}

/**
 * Load the surface. The app patterns first: a pattern decides an entity's base classes, its inherited methods and
 * so what a permission gates, so an app pattern's entity must not derive against `Base`. Throws with the reason.
 */
export async function loadProjectSurface(
	ctx: Context,
	dirs: ProjectSurfaceDirs = {},
): Promise<{ api: ProjectApiContext; surface: ProjectApiSurface }> {
	const loadErrors = await loadAppPatternsForCli(ctx);
	if (loadErrors.length > 0) {
		throw new Error(
			'app patterns could not be loaded, so the surface they contribute cannot be derived:\n' +
				loadErrors.map((e) => `  ${e.file}: ${e.message}`).join('\n'),
		);
	}
	const api = loadProjectApiContext(ctx.cwd, ctx.config as RelationsConfigInput | null | undefined, {
		entitiesDir: dirs.entitiesDir ?? projectLayout(ctx.cwd, ctx.config).entities,
		junctionsDir: dirs.junctionsDir ?? junctionsDirFor(ctx.cwd),
		// Where `relationship new` writes and `entity new` reads them.
		relationshipsDir: relationshipsDirFor(ctx.cwd),
	});
	return { api, surface: deriveProjectApiSurface(api) };
}
