/**
 * The CLI side of the API document's groups (OPENAPI-GROUPS): the `entity new` / `junction new` post-step that derives
 * them from the project's surface and writes `<generated>/openapi-groups.ts`.
 */

import { deriveOpenApiGroups } from '../../derived/api/openapi-groups.js';
import { emitOpenApiGroups, type EmitOpenApiGroupsResult } from '../../emitters/openapi-groups.js';
import type { Context } from './context.js';
import { projectLayout } from './project-layout.js';
import { loadProjectSurface } from './project-surface.js';
import { openApiImport, resolveRuntimeMode } from './runtime-import.js';

export async function regenerateOpenApiGroups(opts: { ctx: Context; dryRun?: boolean }): Promise<EmitOpenApiGroupsResult> {
	const { ctx, dryRun = false } = opts;
	const { api, surface } = await loadProjectSurface(ctx);
	return emitOpenApiGroups(
		deriveOpenApiGroups(surface, api.relations.definitions.values()),
		projectLayout(ctx.cwd, ctx.config).generated,
		openApiImport(resolveRuntimeMode(ctx.config)),
		{ dryRun },
	);
}
