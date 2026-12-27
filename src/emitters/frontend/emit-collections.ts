/**
 * Frontend emitter — per-entity collections (ADR-038, FE-2).
 *
 * Replaces `templates/entity/new/frontend/collections/*`. Each entity emits one
 * `collections/<name>.ts` branched on its resolved sync mode:
 *   - electric → electricCollectionOptions (real-time shape sync)
 *   - api      → queryCollectionOptions backed by the generated REST api client
 *
 * Electric branch ports the deleted `collection.ejs.t` semantics
 * (shapeUrl / useTableParam / columnMapper / columnMapperNeedsCall / parsers /
 * auth), with the `typeof window !== 'undefined'` SSR guard adopted uniformly
 * (it was inconsistent across the templates). The Zod schema is a direct named
 * import from `${dbEntities}/<name>` — `schemaPrefix` is dead.
 */

import { join } from 'node:path';
import { emittedStem } from '../../config/file-naming.js';
import type { EntityRegistryEntry, FrontendEmitContext } from './types';
import { resolveSync } from '../../derived/sync/mode';
import { sortEntities } from './types';
import { timestampBehaviorNames } from '../../behaviors/index.js';
import { isVersionOf } from '../../schema/relationship-kinds.js';
import { resolvedBehaviorNames } from '../../patterns/implied-behaviors.js';
import { withBanner, writeFile, type WriteFile } from './emit-utils';
import { LIVE_MODULE } from './emit-live';
import type { ClientGraph, JunctionCollectionEntry } from './graph-model';

const SOURCE_DESC_SET = 'the entity set';

/**
 * The shape/list base URL expression. With `apiBaseUrlImport`, the literal
 * `${API_BASE_URL}/<plural>`; otherwise the configured base (`shapeUrl` for
 * electric, `apiUrl` for api) joined to the plural.
 */
function baseUrlExpr(base: string, plural: string, apiBaseUrlImport: string | null): string {
	return apiBaseUrlImport ? `\`\${API_BASE_URL}/${plural}\`` : `\`${base}/${plural}\``;
}

/** SSR-safe origin: `''` on the server, `window.location.origin` in the browser. */
const SSR_ORIGIN_EXPR = "typeof window !== 'undefined' ? window.location.origin : ''";

/** How a live collection's feed is asked for, and what is told when it can't be read. */
const LIVE_IMPORT = `import { feedOptions } from '../${LIVE_MODULE}';`;

/** The Electric column types whose parser builds a `Date`. */
const DATE_PARSER_TYPES: ReadonlySet<string> = new Set(['timestamptz', 'timestamp', 'date']);

/**
 * Whether this entity's own table has a date-family column: a `date` / `datetime` field, a version's three times
 * (`version_of`, VERSION-1), or a behavior that adds one (`timestampBehaviorNames()`: `timestamps`, `soft_delete`) —
 * DECLARED or IMPLIED by a pattern, the backend's own rule (`resolvedBehaviorNames` in
 * `src/patterns/implied-behaviors.ts`: declared + pattern-implied).
 *
 * `electricCollectionOptions` types `parser` against the row type: a parser that
 * returns a `Date` is a type error on a row with no `Date` in it (`ParseFunction<never>`),
 * and it is dead config there anyway. A child of `inherits:` is the common case —
 * its table carries no `timestamps` (RFC-0006 R5), so one with no date field of its
 * own (`email`: a subject) would not compile. A context built without `parsed` keeps
 * every parser, as it always did.
 */
function rowCarriesDates(entity: EntityRegistryEntry, ctx: FrontendEmitContext): boolean {
	const parsed = ctx.parsed.get(entity.name);
	if (!parsed) return true;
	const behaviors = resolvedBehaviorNames(parsed.behaviors, { pattern: parsed.pattern, patterns: parsed.patterns });
	if (timestampBehaviorNames().some((b) => behaviors.includes(b))) return true;
	if ([...parsed.relationships.values()].some((r) => isVersionOf(r))) return true;
	return [...parsed.fields.values()].some((f) => f.type === 'date' || f.type === 'datetime');
}

function buildElectricCollection(
	entity: EntityRegistryEntry,
	ctx: FrontendEmitContext,
): string {
	const { config } = ctx;
	// `table` is the SQL name (TABLE-0) — the shape's `table` param; `plural` is
	// the API route segment, which follows the code vocabulary.
	const { camelName, plural, name, fileStem, table } = entity;
	const carriesDates = rowCarriesDates(entity, ctx);

	const imports: string[] = [
		"import { electricCollectionOptions } from '@tanstack/electric-db-collection';",
		"import { createCollection } from '@tanstack/react-db';",
	];
	if (config.columnMapper) {
		imports.push(`import { ${config.columnMapper} } from '@electric-sql/client';`);
	}
	if (config.authFunction) {
		imports.push(`import { ${config.authFunction} } from '${config.authImport}';`);
	}
	if (config.apiBaseUrlImport) {
		imports.push(`import { API_BASE_URL } from '${config.apiBaseUrlImport}';`);
	}
	imports.push(LIVE_IMPORT);
	imports.push(`import { ${camelName}Schema } from '${config.dbEntitiesImport}/${name}';`);

	// shapeOptions.url — SSR-guarded URL construction, two forms.
	let urlBlock: string;
	if (config.useTableParam) {
		urlBlock = `\t\t\turl: new globalThis.URL(
\t\t\t\t'${config.shapeUrl}',
\t\t\t\t${SSR_ORIGIN_EXPR},
\t\t\t).toString(),
\t\t\tparams: {
\t\t\t\ttable: '${table}',
\t\t\t},`;
	} else {
		const shapeUrl = baseUrlExpr(config.shapeUrl, plural, config.apiBaseUrlImport);
		urlBlock = `\t\t\turl: new globalThis.URL(
\t\t\t\t${shapeUrl},
\t\t\t\t${SSR_ORIGIN_EXPR},
\t\t\t).toString(),`;
	}

	const headersBlock = config.authFunction
		? `\n\t\t\theaders: {
\t\t\t\tAuthorization: ${config.authFunction}(),
\t\t\t},`
		: '';

	const parserEntries = Object.entries(config.parsers)
		.filter(([type]) => carriesDates || !DATE_PARSER_TYPES.has(type))
		.map(([type, fn]) => `\t\t\t\t${type}: ${fn},`)
		.join('\n');
	const parserBlock = parserEntries
		? `\n\t\t\tparser: {
${parserEntries}
\t\t\t},`
		: `\n\t\t\tparser: {},`;

	let columnMapperBlock = '';
	if (config.columnMapper) {
		const mapperExpr = config.columnMapperNeedsCall
			? `${config.columnMapper}()`
			: config.columnMapper;
		columnMapperBlock = `\n\t\t\tcolumnMapper: ${mapperExpr},`;
	}

	const body = `${imports.join('\n')}

export const ${camelName}Collection = createCollection(
\telectricCollectionOptions({
\t\tid: '${plural}',
\t\tshapeOptions: {
${urlBlock}${headersBlock}${parserBlock}${columnMapperBlock}
\t\t\t...feedOptions('${plural}'),
\t\t},
\t\tschema: ${camelName}Schema,
\t\tgetKey: (item) => item.id,
\t}),
);
`;
	return withBanner(`entities/${name}.yaml`, body);
}

function buildApiCollection(
	entity: EntityRegistryEntry,
	ctx: FrontendEmitContext,
): string {
	const { config } = ctx;
	const { camelName, plural, name, fileStem } = entity;

	const imports = [
		"import { queryCollectionOptions } from '@tanstack/query-db-collection';",
		"import { createCollection } from '@tanstack/react-db';",
		"import { queryClient } from '../query-client';",
		`import { ${camelName}Api } from '../api/${fileStem}';`,
		`import { ${camelName}Schema } from '${config.dbEntitiesImport}/${name}';`,
	];

	const body = `${imports.join('\n')}

export const ${camelName}Collection = createCollection(
\tqueryCollectionOptions({
\t\tid: '${plural}',
\t\tqueryKey: ['${plural}'],
\t\tqueryClient,
\t\t// pagination-by-default: the list endpoint returns a Page<T> envelope, so
\t\t// unwrap \`.items\` to seed the collection with rows (the first page). The
\t\t// paged table drives later fetches via the sync-layer useList; off-page FK
\t\t// resolution hydrates from the full-fetch escape hatch (store/resolvers.ts).
\t\t// async/await (not \`.then\`) so queryCollectionOptions' overload inference
\t\t// keeps \`getKey\`'s \`item\` typed — the .then() form collapses it to unknown.
\t\tqueryFn: async () => {
\t\t\tconst page = await ${camelName}Api.list();
\t\t\treturn page.items;
\t\t},
\t\tgetKey: (item) => item.id,
\t\tschema: ${camelName}Schema,
\t}),
);
`;
	return withBanner(`entities/${name}.yaml`, body);
}

/**
 * Build `collections/<junction>.ts` — the link rows of a junction (FE-REL §4.2).
 *
 * A junction hop is a join through the LINK rows, so they have to be in the
 * browser like any other collection. Electric only, and deliberately so:
 * `junction new` emits no controller, so junction rows have no REST surface to
 * back a `queryCollectionOptions` branch. Only a live link has one
 * (`ClientGraph.junctions`: both the entities it joins are live), and a hop
 * from what syncs through one that isn't is the cross-mode generation error
 * rather than an import of a file that was never written.
 *
 * Two things differ from an entity collection, both forced by the junction's
 * own shape (`templates/junction/new/entity.ejs.t`):
 *
 *  - **no surrogate `id`.** The table's primary key is the composite of its two
 *    FK columns, so `getKey` is that pair rather than `item.id`.
 *  - **the row type is consumer-owned like every other.** `locations.dbEntities`
 *    names a module the consumer provides (ADR-038); a junction's schema lives
 *    there beside the entities' for the same reason.
 */
export function buildJunctionCollectionFile(
	junction: JunctionCollectionEntry,
	ctx: FrontendEmitContext,
): string {
	const { config } = ctx;
	const { camelName, plural, name, table } = junction;

	const imports: string[] = [
		"import { electricCollectionOptions } from '@tanstack/electric-db-collection';",
		"import { createCollection } from '@tanstack/react-db';",
	];
	if (config.columnMapper) {
		imports.push(`import { ${config.columnMapper} } from '@electric-sql/client';`);
	}
	if (config.authFunction) {
		imports.push(`import { ${config.authFunction} } from '${config.authImport}';`);
	}
	if (config.apiBaseUrlImport) {
		imports.push(`import { API_BASE_URL } from '${config.apiBaseUrlImport}';`);
	}
	imports.push(LIVE_IMPORT);
	imports.push(`import { ${camelName}Schema } from '${config.dbEntitiesImport}/${name}';`);

	let urlBlock: string;
	if (config.useTableParam) {
		urlBlock = `\t\t\turl: new globalThis.URL(
\t\t\t\t'${config.shapeUrl}',
\t\t\t\t${SSR_ORIGIN_EXPR},
\t\t\t).toString(),
\t\t\tparams: {
\t\t\t\ttable: '${table}',
\t\t\t},`;
	} else {
		const shapeUrl = baseUrlExpr(config.shapeUrl, plural, config.apiBaseUrlImport);
		urlBlock = `\t\t\turl: new globalThis.URL(
\t\t\t\t${shapeUrl},
\t\t\t\t${SSR_ORIGIN_EXPR},
\t\t\t).toString(),`;
	}

	const headersBlock = config.authFunction
		? `\n\t\t\theaders: {
\t\t\t\tAuthorization: ${config.authFunction}(),
\t\t\t},`
		: '';

	const parserEntries = Object.entries(config.parsers)
		.map(([type, fn]) => `\t\t\t\t${type}: ${fn},`)
		.join('\n');
	const parserBlock = parserEntries
		? `\n\t\t\tparser: {
${parserEntries}
\t\t\t},`
		: `\n\t\t\tparser: {},`;

	let columnMapperBlock = '';
	if (config.columnMapper) {
		const mapperExpr = config.columnMapperNeedsCall
			? `${config.columnMapper}()`
			: config.columnMapper;
		columnMapperBlock = `\n\t\t\tcolumnMapper: ${mapperExpr},`;
	}

	const [leftKey, rightKey] = junction.keyColumns;
	const body = `${imports.join('\n')}

export const ${camelName}Collection = createCollection(
\telectricCollectionOptions({
\t\tid: '${plural}',
\t\tshapeOptions: {
${urlBlock}${headersBlock}${parserBlock}${columnMapperBlock}
\t\t\t...feedOptions('${plural}'),
\t\t},
\t\tschema: ${camelName}Schema,
\t\t// Composite primary key — a junction table carries no surrogate \`id\`.
\t\tgetKey: (item) => \`\${item.${leftKey}}:\${item.${rightKey}}\`,
\t}),
);
`;
	return withBanner(`junctions/${name}.yaml`, body);
}

/**
 * Build `collections/<name>.ts` for a single entity, branched on its resolved
 * sync mode (`resolveSync`, `src/derived/sync/`).
 */
export function buildCollectionFile(
	entity: EntityRegistryEntry,
	ctx: FrontendEmitContext,
): string {
	const { mode } = resolveSync(entity.sync, ctx.config.globalSyncMode);
	return mode === 'api'
		? buildApiCollection(entity, ctx)
		: buildElectricCollection(entity, ctx);
}

/**
 * `collections/index.ts` — `export * from './<stem>'` per entity and per
 * emitted junction, sorted by file name so entities and junctions interleave
 * deterministically. Stems come from the one naming rule (#695/#684).
 */
export function buildCollectionsIndexFile(
	ctx: FrontendEmitContext,
	junctions: JunctionCollectionEntry[] = [],
): string {
	const names = [
		...sortEntities(ctx.entities).map((e) => e.fileStem),
		...junctions.map((j) => emittedStem(j.name)),
	].sort((a, b) => a.localeCompare(b));
	const lines = names.map((n) => `export * from './${n}';`);
	return withBanner(SOURCE_DESC_SET, `${lines.join('\n')}\n`);
}

/**
 * Emit `collections/<entity>.ts` (sorted) and `collections/index.ts` into
 * `<outDir>/collections`. Returns written paths.
 */
export function emitCollections(
	ctx: FrontendEmitContext,
	outDir: string,
	graph: ClientGraph | null = null,
	write: WriteFile = writeFile,
): string[] {
	const collectionsDir = join(outDir, 'collections');
	const entities = sortEntities(ctx.entities);
	const junctions = graph?.junctions ?? [];
	const written: string[] = [];

	for (const entity of entities) {
		const filePath = join(collectionsDir, `${entity.fileStem}.ts`);
		write(filePath, buildCollectionFile(entity, ctx));
		written.push(filePath);
	}

	for (const junction of junctions) {
		// The file stem must be the one the barrel exports — `emittedStem`, the
		// #695/#684 naming rule — not the raw junction name. A single-word
		// junction spells the same either way; a multi-word one does not, and the
		// barrel's `./opportunity-tag` then pointed at an emitted
		// `opportunity_tag.ts` that TypeScript could not resolve.
		const filePath = join(collectionsDir, `${emittedStem(junction.name)}.ts`);
		write(filePath, buildJunctionCollectionFile(junction, ctx));
		written.push(filePath);
	}

	const indexPath = join(collectionsDir, 'index.ts');
	write(indexPath, buildCollectionsIndexFile(ctx, junctions));
	written.push(indexPath);

	return written;
}
