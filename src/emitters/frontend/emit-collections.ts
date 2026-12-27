/**
 * Frontend emitter — per-entity collections (ADR-038, FE-2).
 *
 * Replaces `templates/entity/new/frontend/collections/*`. Each entity emits one
 * `collections/<name>.ts` branched on its resolved sync mode:
 *   - electric → electricCollectionOptions (real-time shape sync)
 *   - api      → queryCollectionOptions backed by the generated REST api client
 *
 * Electric branch ports the deleted `collection.ejs.t` semantics
 * (shapeUrl / useTableParam / auth), with the `typeof window !== 'undefined'` SSR guard adopted uniformly
 * (it was inconsistent across the templates). A collection has no `schema:`: its row
 * type is its type argument, from `rows/`, and the server validates what is written.
 */

import { join } from 'node:path';
import { emittedStem } from '../../config/file-naming.js';
import type { EntityRegistryEntry, FrontendEmitContext } from './types';
import { resolveSync } from '../../derived/sync/mode';
import { sortEntities } from './types';
import { withBanner, writeFile, type WriteFile } from './emit-utils';
import { FEED_DATES, LIVE_MODULE } from './emit-live';
import { clientRowTypes, renamedColumns, ROWS_DIR, tableDateKinds } from './emit-rows';
import type { ClientGraph, JunctionCollectionEntry } from './graph-model';

const SOURCE_DESC_SET = 'the entity set';

/**
 * TanStack DB makes no index unless it is told to. Without one, every query by an id or a foreign key reads the whole
 * collection, and a join loads all of its other side and warns (FE-0 has the measurements).
 */
const COLLECTION_IMPORT = "import { BTreeIndex, createCollection } from '@tanstack/react-db';";
const INDEXING = `\t\tautoIndex: 'eager',\n\t\tdefaultIndexType: BTreeIndex,`;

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

/** What a feed's parser reads: the kinds of date its table has, and no other. */
function feedDates(kinds: ReadonlySet<string>): { imports: string; parser: string } {
	const used = Object.entries(FEED_DATES).filter(([kind]) => kinds.has(kind));
	const names = ['feedOptions', ...used.map(([, d]) => d.reader)].sort();
	return {
		imports: `import { ${names.join(', ')} } from '../${LIVE_MODULE}';`,
		parser: used.length > 0 ? `\n\t\t\tparser: {\n${used.map(([, d]) => `\t\t\t\t${d.type}: ${d.reader},`).join('\n')}\n\t\t\t},` : '',
	};
}

/**
 * A feed names its columns as the database does. The mapper is printed from the same facts as the row type, so it lists
 * the columns whose two names differ; with none there is no mapper.
 */
function columnNames(renamed: readonly [string, string][]): { imports: string[]; block: string } {
	if (renamed.length === 0) return { imports: [], block: '' };
	const lines = renamed.map(([column, prop]) => `\t\t\t\t${column}: '${prop}',`).join('\n');
	return {
		imports: ["import { createColumnMapper } from '@electric-sql/client';"],
		block: `\n\t\t\tcolumnMapper: createColumnMapper({\n${lines}\n\t\t\t}),`,
	};
}

function buildElectricCollection(
	entity: EntityRegistryEntry,
	ctx: FrontendEmitContext,
): string {
	const { config } = ctx;
	// `table` is the SQL name (TABLE-0) — the shape's `table` param; `plural` is
	// the API route segment, which follows the code vocabulary.
	const { camelName, plural, name, fileStem, table } = entity;
	const dates = feedDates(tableDateKinds(entity.name, ctx));
	const columns = columnNames(renamedColumns(entity.name, ctx));
	const { row } = clientRowTypes(entity, ctx);

	const imports: string[] = [
		"import { electricCollectionOptions } from '@tanstack/electric-db-collection';",
		COLLECTION_IMPORT,
	];
	imports.push(...columns.imports);
	if (config.authFunction) {
		imports.push(`import { ${config.authFunction} } from '${config.authImport}';`);
	}
	if (config.apiBaseUrlImport) {
		imports.push(`import { API_BASE_URL } from '${config.apiBaseUrlImport}';`);
	}
	imports.push(dates.imports);
	imports.push(`import type { ${row} } from '../${ROWS_DIR}/${fileStem}';`);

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

	const body = `${imports.join('\n')}

export const ${camelName}Collection = createCollection(
\telectricCollectionOptions<${row}>({
\t\tid: '${plural}',
${INDEXING}
\t\tshapeOptions: {
${urlBlock}${headersBlock}${dates.parser}${columns.block}
\t\t\t...feedOptions('${plural}'),
\t\t},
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
	const { camelName, plural, name, fileStem } = entity;
	const { held } = clientRowTypes(entity, ctx);

	const imports = [
		"import { queryCollectionOptions } from '@tanstack/query-db-collection';",
		COLLECTION_IMPORT,
		"import { queryClient } from '../query-client';",
		`import { ${camelName}Api } from '../api/${fileStem}';`,
		`import type { ${held} } from '../${ROWS_DIR}/${fileStem}';`,
	];

	const body = `${imports.join('\n')}

export const ${camelName}Collection = createCollection(
\tqueryCollectionOptions({
\t\tid: '${plural}',
${INDEXING}
\t\tqueryKey: ['${plural}'],
\t\tqueryClient,
\t\t// pagination-by-default: the list endpoint returns a Page<T> envelope, so
\t\t// unwrap \`.items\` to seed the collection with rows (the first page). The
\t\t// paged table drives later fetches via the sync-layer useList; off-page FK
\t\t// resolution hydrates from the full-fetch escape hatch (store/resolvers.ts).
\t\t// async/await (not \`.then\`) so queryCollectionOptions' overload inference
\t\t// keeps \`getKey\`'s \`item\` typed — the .then() form collapses it to unknown.
\t\tqueryFn: async (): globalThis.Promise<${held}[]> => {
\t\t\tconst page = await ${camelName}Api.list();
\t\t\treturn page.items;
\t\t},
\t\tgetKey: (item) => item.id,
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
 *  - **no surrogate `id`.** The table's primary key is composite (its two FK
 *    columns, and `role` when the role has `choices:`), so `getKey` is every
 *    column of it rather than `item.id`.
 *  - **the row type is the link's whole table** (`rows/<link>.ts`).
 */
export function buildJunctionCollectionFile(
	junction: JunctionCollectionEntry,
	ctx: FrontendEmitContext,
): string {
	const { config } = ctx;
	const { camelName, plural, name, table } = junction;
	const columns = columnNames(renamedColumns(name, ctx, true));

	const imports: string[] = [
		"import { electricCollectionOptions } from '@tanstack/electric-db-collection';",
		COLLECTION_IMPORT,
	];
	imports.push(...columns.imports);
	if (config.authFunction) {
		imports.push(`import { ${config.authFunction} } from '${config.authImport}';`);
	}
	if (config.apiBaseUrlImport) {
		imports.push(`import { API_BASE_URL } from '${config.apiBaseUrlImport}';`);
	}
	const dates = feedDates(tableDateKinds(name, ctx, true));
	const { className } = junction;
	imports.push(dates.imports);
	imports.push(`import type { ${className} } from '../${ROWS_DIR}/${emittedStem(name)}';`);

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

	const key = junction.keyColumns.map((prop) => `\${item.${prop}}`).join(':');
	const body = `${imports.join('\n')}

export const ${camelName}Collection = createCollection(
\telectricCollectionOptions<${className}>({
\t\tid: '${plural}',
${INDEXING}
\t\tshapeOptions: {
${urlBlock}${headersBlock}${dates.parser}${columns.block}
\t\t\t...feedOptions('${plural}'),
\t\t},
\t\t// Composite primary key — a junction table carries no surrogate \`id\`.
\t\tgetKey: (item) => \`${key}\`,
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
