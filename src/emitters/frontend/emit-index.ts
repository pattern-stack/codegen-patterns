/**
 * Frontend emitter — root barrel (ADR-038, FE-3).
 *
 * Ports pts `index.ts.j2`: section-commented `export *` of every sub-barrel
 * (config, query-client, api, collections, entities, fields) plus the store
 * module barrel. Prepends the version-pairing block from `deps.ts` as a comment
 * table so package drift is visible in the consumer
 * (docs/specs/2026-06-04-frontend-pipeline-rebuild.md → "Version pairing").
 *
 * The exported name families are disjoint (collections → \`<camel>Collection\`,
 * api → \`<camel>Api\`, entities → hooks, fields → \`<camel>Fields\`/Metadata,
 * store → \`store\`/resolvers/lookups), so a flat \`export *\` of each barrel
 * never collides.
 */

import { join } from 'node:path';
import type { FrontendEmitContext } from './types';
import { sortEntities } from './types';
import { CLIENT_TYPES } from './emit-api';
import { LIVE_MODULE } from './emit-live';
import { SESSION_MODULE } from './emit-session';
import { rowClassNames } from './emit-rows';
import { withBanner, writeFile, type WriteFile } from './emit-utils';
import { FRONTEND_DEP_OVERRIDES, FRONTEND_EMITTED_DEPS } from './deps';

const SOURCE_DESC_SET = 'the entity set';

/**
 * The types the other barrels export under fixed names. An entity may be called one of them (`page`), and two `export *`
 * of one name is an error, so the root barrel names the entity's row type, which then wins. The other one is still
 * reached from its own module.
 */
export const FIXED_TYPES: ReadonlySet<string> = new Set([
	...CLIENT_TYPES,
	'SyncMode', 'EntityName', 'EntitySyncConfig', // config
	'AppStore', 'Resolvers', 'EntityLookups', // store
	'Graph', // graph
	'ProviderStatus', 'CatalogVendor', 'CatalogCategory', // providers
]);

function rowTypes(ctx: FrontendEmitContext): string {
	const taken = rowClassNames(ctx).filter((name) => FIXED_TYPES.has(name));
	const wins = taken.length > 0 ? `export type { ${taken.join(', ')} } from './rows/index';\n` : '';
	return `// The row types: what a feed carries and what each REST read answers\nexport type * from './rows/index';\n${wins}\n`;
}

/** The component is a value, so beside an entity's row type `Session` it can't be named here: the entity's wins, as above. */
function session(ctx: FrontendEmitContext, rows: boolean): string {
	// Only a context with row types can have one of that name.
	const taken = rows && rowClassNames(ctx).includes('Session');
	return `// Whose rows this page holds${taken ? `. The component <Session> is in './${SESSION_MODULE}': the name is an entity's here` : ''}
export { ${taken ? '' : 'Session, '}setSession } from './${SESSION_MODULE}';
`;
}

/**
 * Render the version-pairing block as an aligned comment table. The emitted
 * imports target these package ranges; the consumer's frontend `package.json`
 * must install them (see `deps.ts`).
 *
 * The exact pins and the `overrides` stanza together keep one `@tanstack/db`
 * (and so one type identity) in the tree (FE-0, #620 — see `deps.ts`). `project init` merges both into the frontend
 * `package.json`; they are restated here because this comment is the only
 * place the contract is visible from inside a consumer's tree.
 */
export function buildVersionPairingComment(): string {
	const entries = Object.entries(FRONTEND_EMITTED_DEPS);
	const nameWidth = Math.max(...entries.map(([name]) => name.length));
	const rows = entries
		.map(([name, range]) => ` *   ${name.padEnd(nameWidth)}  ${range}`)
		.join('\n');
	const overrideRows = Object.entries(FRONTEND_DEP_OVERRIDES)
		.map(([name, spec]) => ` *   "${name}": "${spec}"`)
		.join('\n');
	return ` * Version pairing — the emitted imports require these package ranges in the
 * consumer's frontend package.json:
 *
${rows}
 *
 * The four @tanstack/*db* pins move together or not at all: any other version
 * splits @tanstack/db into several copies and the emitted collections stop
 * type-checking. This "overrides" entry (npm/bun; "pnpm.overrides" for pnpm,
 * "resolutions" for yarn) is needed too: @pattern-stack/frontend-patterns asks
 * for an older @tanstack/db, and without it gets a copy of its own:
 *
${overrideRows}`;
}

/** What not every project has: the graph needs an edge, `sync/live.ts` a live collection. */
export interface OptionalModules {
	graph?: boolean;
	live?: boolean;
	rows?: boolean;
}

/**
 * `index.ts` — the root barrel. Section comments + `export *` of each sub-barrel,
 * prefixed by the version-pairing comment.
 */
export function buildRootIndexFile(
	ctx: FrontendEmitContext,
	has: OptionalModules = {},
): string {
	const entities = sortEntities(ctx.entities);
	const entityList = entities
		.map((e) => ` * - ${e.className}`)
		.join('\n');

	const body = `/**
 * Generated frontend data layer.
 *
 * Entities:
${entityList || ' * (none)'}
 *
${buildVersionPairingComment()}
 */

// Per-entity sync configuration
export * from './config';

// Shared TanStack QueryClient
export * from './query-client';

${session(ctx, has.rows === true)}
${has.rows ? rowTypes(ctx) : ''}// REST api client
export * from './api/index';

// TanStack DB collections (per-entity sync mode)
export * from './collections/index';

${
	has.live
		? `// What is wrong with a live feed
export { FeedProblem, feedProblem, useFeedProblem, type FeedId } from './${LIVE_MODULE}';

`
		: ''
}// Entity hooks (createEntityHooks wiring)
export * from './entities/index';

// Field metadata (DataGrid / forms / admin)
export * from './fields/index';
${
	ctx.providers && ctx.providers.length > 0
		? `
// Providers catalog (definitions/providers + frontend.catalog.categories)
export * from './providers';
`
		: ''
}
// Unified store (entities + collections + resolvers + lookups)
export * from './store/module-index';
${
	has.graph
		? `
// The client relation graph + typed traversal accessors (ADR-044 §5)
export * from './graph/index';
`
		: ''
}`;
	return withBanner(SOURCE_DESC_SET, body);
}

/**
 * Emit the root `index.ts` into `<outDir>`. Returns the written path.
 *
 * `has` comes from what the other steps actually wrote, so the barrel never exports a module that was not emitted.
 */
export function emitIndex(
	ctx: FrontendEmitContext,
	outDir: string,
	has: OptionalModules = {},
	write: WriteFile = writeFile,
): string[] {
	const indexPath = join(outDir, 'index.ts');
	write(indexPath, buildRootIndexFile(ctx, has));
	return [indexPath];
}
