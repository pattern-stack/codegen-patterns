/**
 * `sync:`: how an entity's rows reach the browser (ADR-038, SYNC-1). The words, once: the entity schema (`entity.sync`)
 * and the config schema (`frontend.sync.mode`) both read them here. What a declaration resolves to is
 * `src/derived/sync/`'s.
 *
 * Ships in the package's `files` (the entity and config schemas do), so it may import only `./zod.js`.
 */

import { z } from './zod.js';

/** `api`: requested over HTTP. `electric`: a feed Electric streams from Postgres. */
export const SYNC_MODES = ['api', 'electric'] as const;
export type SyncMode = (typeof SYNC_MODES)[number];

/** `whole`: the browser loads every row of the feed. `on_demand`: only the rows a screen asks for. */
export const SYNC_LOADS = ['whole', 'on_demand'] as const;
export type SyncLoad = (typeof SYNC_LOADS)[number];

/** `entity.sync`: a mode, or a mode and how a feed is loaded. */
export const SyncDeclarationSchema = z.union(
	[
		z.enum(SYNC_MODES),
		z
			.object({
				mode: z.enum(SYNC_MODES),
				load: z.enum(SYNC_LOADS).optional().describe('How a feed is loaded: whole (default), or on_demand'),
			})
			.strict()
			.refine((sync) => sync.load === undefined || sync.mode === 'electric', {
				path: ['load'],
				message: "'load' says how a feed is loaded, and an entity with mode: api has no feed. Drop load, or write mode: electric",
			}),
	],
	{ error: "sync is 'api', 'electric', or { mode: electric, load: whole | on_demand }" },
);
export type SyncDeclaration = z.infer<typeof SyncDeclarationSchema>;

/** The two keys SYNC-1 deleted, each refused by name: `sync:` is the one key that says an entity syncs. */
export const EXPOSE_ELECTRIC_IS_SYNC =
	"'electric' is not a layer of 'expose': write 'sync: electric' under entity: to stream the entity's rows";
export const INTEGRATION_ELECTRIC_IS_SYNC =
	"'integration.electric' is not a key: write 'sync: electric' under entity: to stream the entity's rows";
