/**
 * Whether this project serves feeds, and with what (SYNC-2): an entity syncs, and the target has routes a browser can
 * reach. The one answer for the settings, the modules barrel, `<generated>/http.ts`, the feeds' own files and the vendored
 * runtime, so none of them is written without the others.
 */
import { configOrDefaults } from '../../config/project-config.js';
import { asksForFeed, projectSyncMode } from '../../derived/sync/index.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { targetPairRow } from '../../targets/pairs.js';
import { SYNC_LAYERS, syncHttp, type SyncHttp, type SyncLayer } from '../../targets/sync.js';
import { invalidDefinitionError } from '../../utils/definition-invariant.js';
import { listEntityYamls } from '../../utils/find-yaml-files.js';
import { loadEntitiesFromYaml } from '../../utils/yaml-loader.js';
import type { Context } from './context.js';
import { projectLayout } from './project-layout.js';

/** The `http` value feeds are served with, and the entities that ask for one. Null: none does, or there are no routes to serve them. */
function served(ctx: Context, dirs: { entitiesDir?: string }): { http: SyncHttp; asking: EntityDefinition[] } | null {
	const { target } = configOrDefaults(ctx.config);
	// A storage-only database (SQLite) has no HTTP layer, whatever `target.http` resolves to.
	const http = targetPairRow(target).layers === 'storage' ? null : syncHttp(target);
	if (http === null) return null;
	const layout = projectLayout(ctx.cwd, ctx.config);
	const { successes, failures } = loadEntitiesFromYaml(listEntityYamls(dirs.entitiesDir ?? layout.entities, layout.nonEntityDirs));
	// Not skipped: it may be the one that syncs.
	if (failures.length > 0) throw invalidDefinitionError(failures[0]!);
	const mode = projectSyncMode(ctx.config);
	const asking = successes.map(({ definition }) => definition).filter((definition) => asksForFeed(definition, mode));
	return asking.length > 0 ? { http, asking } : null;
}

/** The `http` value feeds are served with, or null: nothing syncs, or there are no routes to serve them. */
export function syncHttpOf(ctx: Context, dirs: { entitiesDir?: string } = {}): SyncHttp | null {
	return served(ctx, dirs)?.http ?? null;
}

/** Whether a feed has custom fields (FIELDS-2): its route reads them, so it is handed the app's database. */
export function feedsHaveCustomFields(ctx: Context, dirs: { entitiesDir?: string } = {}): boolean {
	return served(ctx, dirs)?.asking.some((definition) => definition.custom_fields !== undefined) ?? false;
}

/** {@link syncHttpOf}'s row of `SYNC_LAYERS`. */
export function syncLayerOf(ctx: Context, dirs: { entitiesDir?: string } = {}): SyncLayer | null {
	const http = syncHttpOf(ctx, dirs);
	return http === null ? null : SYNC_LAYERS[http];
}
