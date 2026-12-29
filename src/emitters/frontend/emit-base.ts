/**
 * Frontend emitter — base files: `query-client.ts` + `config.ts` (ADR-038, FE-2).
 *
 * Ports pts `query_client.ts.j2` (shared QueryClient) and `config.ts.j2`
 * (per-entity sync modes). `offline` is intentionally absent
 * from the emitted `SyncMode` — deferred per
 * docs/specs/2026-06-04-frontend-pipeline-rebuild.md OQ-6.
 */

import { join } from 'node:path';
import type { FrontendEmitContext } from './types';
import { resolveSync } from '../../derived/sync/mode';
import { sortEntities } from './types';
import { SESSION_HOLDERS_MODULE } from './emit-session-holders';
import { withBanner, writeFile, type WriteFile } from './emit-utils';

const SOURCE_DESC = 'the entity set';

/**
 * `query-client.ts` — the shared TanStack QueryClient. Ported verbatim from pts
 * `query_client.ts.j2` (staleTime 60s, gcTime 5m, replaceability comment).
 * Entity-independent, so the body is constant.
 */
export function buildQueryClientFile(): string {
	const body = `import { QueryClient } from '@tanstack/react-query';
import { emptyWithSession } from './${SESSION_HOLDERS_MODULE}';

/**
 * The QueryClient of the REST-backed (\`api\` sync mode) collections. Give it to the page's \`QueryClientProvider\`, or give
 * that one of your own: the generated hooks then go through yours. Both let go of all they hold when the session changes.
 */
export const queryClient = new QueryClient({
\tdefaultOptions: {
\t\tqueries: {
\t\t\tstaleTime: 60 * 1000, // 60s
\t\t\tgcTime: 5 * 60 * 1000, // 5m
\t\t},
\t},
});
emptyWithSession(queryClient);
`;
	return withBanner(SOURCE_DESC, body);
}

/**
 * `config.ts` — per-entity sync modes. Ported from
 * pts `config.ts.j2`. The `defaultConfig` table is built from each entity's
 * resolved mode; `getSyncMode` reads it.
 */
export function buildConfigFile(ctx: FrontendEmitContext): string {
	const entities = sortEntities(ctx.entities);

	const entityNameUnion =
		entities.length > 0
			? entities.map((e) => `'${e.name}'`).join(' | ')
			: 'string';

	const defaultEntries = entities
		.map((e) => `\t${e.name}: { mode: '${resolveSync(e.sync, ctx.config.globalSyncMode).mode}' },`)
		.join('\n');

	const body = `/**
 * Per-entity sync configuration.
 *
 * \`mode\` selects the collection backing for an entity:
 *   - 'electric' → real-time shape sync (electricCollectionOptions)
 *   - 'api'      → REST via TanStack Query (queryCollectionOptions)
 *
 * The offline mode (Electric + Dexie) is deferred — see
 * docs/specs/2026-06-04-frontend-pipeline-rebuild.md OQ-6.
 */

export type SyncMode = 'api' | 'electric';

export type EntityName = ${entityNameUnion};

export interface EntitySyncConfig {
\tmode: SyncMode;
}

/** Resolved per-entity sync modes (per-entity \`sync:\` over global default). */
export const defaultConfig: Record<EntityName, EntitySyncConfig> = {
${defaultEntries}
};

/** How an entity's rows reach the browser. Its collection is generated for this mode, so it can't change at runtime. */
export function getSyncMode(entity: EntityName): SyncMode {
\treturn defaultConfig[entity].mode;
}
`;
	return withBanner(SOURCE_DESC, body);
}

/**
 * Emit the base files into `outDir`. Returns written paths (sorted by emit
 * order: query-client, then config).
 */
export function emitBase(ctx: FrontendEmitContext, outDir: string, write: WriteFile = writeFile): string[] {
	const written: string[] = [];

	const queryClientPath = join(outDir, 'query-client.ts');
	write(queryClientPath, buildQueryClientFile());
	written.push(queryClientPath);

	const configPath = join(outDir, 'config.ts');
	write(configPath, buildConfigFile(ctx));
	written.push(configPath);

	return written;
}
