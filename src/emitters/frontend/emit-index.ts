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
import { CUSTOM_FIELDS_MODULE } from './emit-custom-fields';
import { LIVE_MODULE } from './emit-live';
import { SESSION_MODULE } from './emit-session';
import { SESSION_HOLDERS_MODULE } from './emit-session-holders';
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

/**
 * What the root names one by one from a module of the runtime. Such an export hides a row type of the same name without
 * an error, so where an entity's row type has the name, the root leaves it out: the row type wins, and the other one is
 * reached from its module.
 */
export const NAMED_EXPORTS = {
	session: { from: SESSION_MODULE, names: ['Session', 'SessionOver', 'setSession'] },
	holders: { from: SESSION_HOLDERS_MODULE, names: ['emptyWithSession'] },
	live: { from: LIVE_MODULE, names: ['FeedProblem', 'feedProblem', 'useFeedProblem', 'type FeedId'] },
	customFields: { from: CUSTOM_FIELDS_MODULE, names: ['type CustomFieldDefinition', 'type CustomFieldOption'] },
} as const;

/** The export of one module of {@link NAMED_EXPORTS}, under its comment. */
function named(module: keyof typeof NAMED_EXPORTS, comment: string, rows: ReadonlySet<string>): string {
	const { from, names } = NAMED_EXPORTS[module];
	const exported: readonly string[] = names;
	const isRow = (name: string): boolean => rows.has(name.replace(/^type /, ''));
	const lost = exported.filter(isRow).map((name) => name.replace(/^type /, ''));
	const said = lost.length > 0 ? `. A row type has ${lost.length > 1 ? 'the names' : 'the name'} ${lost.join(', ')} here: the other is in './${from}'` : '';
	return `// ${comment}${said}\nexport { ${exported.filter((name) => !isRow(name)).join(', ')} } from './${from}';\n`;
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
 * for an older @tanstack/db, and without it gets a copy of its own. Added to a
 * project that is installed already, it does nothing until its lock file and
 * node_modules are deleted and installed again:
 *
${overrideRows}`;
}

/** What not every project has: the graph needs an edge, `sync/live.ts` a live collection. */
export interface OptionalModules {
	graph?: boolean;
	live?: boolean;
	rows?: boolean;
	customFields?: boolean;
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

	// Only a context with row files can have a row type of one of those names.
	const rows = new Set(has.rows ? rowClassNames(ctx) : []);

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

${named('session', 'Whose rows this page holds', rows)}${named('holders', 'Has a query client of the app let go of its rows with the session', rows)}
${has.rows ? rowTypes(ctx) : ''}// REST api client
export * from './api/index';
${has.customFields ? `\n${named('customFields', 'The fields a workspace has defined, as a form hook answers them', rows)}` : ''}
// TanStack DB collections (per-entity sync mode)
export * from './collections/index';

${
	has.live
		? `${named('live', 'What is wrong with a live feed', rows)}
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
