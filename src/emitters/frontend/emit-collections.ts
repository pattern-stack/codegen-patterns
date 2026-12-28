/**
 * Frontend emitter — per-entity collections (ADR-038, FE-2).
 *
 * Replaces `templates/entity/new/frontend/collections/*`. Each entity emits one
 * `collections/<name>.ts` branched on its resolved sync mode:
 *   - electric → liveCollection (a feed, by its name)
 *   - api      → queryCollectionOptions backed by the generated REST api client
 *
 * A live collection names its feed, how its dates and columns are read, and its key. Where the feed is, who asks and what
 * becomes of the rows are `sync/live.ts`'s (`liveCollection`): no table, filter, column list or parameter is in browser code. A
 * collection has no `schema:`: its row type is its type argument, from `rows/`, and the server validates what is written.
 */

import { join } from 'node:path';
import { emittedStem } from '../../config/file-naming.js';
import type { EntityRegistryEntry, FrontendEmitContext } from './types';
import { resolveSync } from '../../derived/sync/mode';
import { sortEntities } from './types';
import { SESSION_HOLDERS_MODULE } from './emit-session-holders';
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

/** What a feed's parser reads: the kinds of date its table has, and no other. */
function feedDates(kinds: ReadonlySet<string>): { imports: string; parser: string } {
	const used = Object.entries(FEED_DATES).filter(([kind]) => kinds.has(kind));
	const names = ['liveCollection', ...used.map(([, d]) => d.reader)].sort();
	return {
		imports: `import { ${names.join(', ')} } from '../${LIVE_MODULE}';`,
		parser: used.length > 0 ? `\n\t\tparser: {\n${used.map(([, d]) => `\t\t\t${d.type}: ${d.reader},`).join('\n')}\n\t\t},` : '',
	};
}

/**
 * A feed names its columns as the database does. The mapper is printed from the same facts as the row type, so it lists
 * the columns whose two names differ; with none there is no mapper.
 */
function columnNames(renamed: readonly [string, string][]): { imports: string[]; block: string } {
	if (renamed.length === 0) return { imports: [], block: '' };
	const lines = renamed.map(([column, prop]) => `\t\t\t${column}: '${prop}',`).join('\n');
	return {
		imports: ["import { createColumnMapper } from '@electric-sql/client';"],
		block: `\n\t\tcolumnMapper: createColumnMapper({\n${lines}\n\t\t}),`,
	};
}

/** `collections/<feed>.ts` of a live entity or a live link: what of its feed is its own. */
function liveCollectionFile(own: {
	source: string;
	camelName: string;
	/** The feed's name, which is the collection's id too. */
	feed: string;
	/** The row type, and the module of `rows/` it is in. */
	row: string;
	rowsFile: string;
	dateKinds: ReadonlySet<string>;
	renamed: readonly [string, string][];
	/** The lines of `getKey`, without their indent. */
	key: readonly string[];
}): string {
	const dates = feedDates(own.dateKinds);
	const columns = columnNames(own.renamed);
	const imports = [COLLECTION_IMPORT, ...columns.imports, dates.imports, `import type { ${own.row} } from '../${ROWS_DIR}/${own.rowsFile}';`];
	const body = `${imports.join('\n')}

export const ${own.camelName}Collection = createCollection(
\tliveCollection<${own.row}>('${own.feed}', {
${INDEXING}${dates.parser}${columns.block}
${own.key.map((line) => `\t\t${line}`).join('\n')}
\t}),
);
`;
	return withBanner(own.source, body);
}

function buildElectricCollection(
	entity: EntityRegistryEntry,
	ctx: FrontendEmitContext,
): string {
	return liveCollectionFile({
		source: `entities/${entity.name}.yaml`,
		camelName: entity.camelName,
		feed: entity.plural,
		row: clientRowTypes(entity, ctx).row,
		rowsFile: entity.fileStem,
		dateKinds: tableDateKinds(entity.name, ctx),
		renamed: renamedColumns(entity.name, ctx),
		key: ['getKey: (item) => item.id,'],
	});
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
		`import { ofEachSession } from '../${SESSION_HOLDERS_MODULE}';`,
		`import { ${camelName}Api } from '../api/${fileStem}';`,
		`import type { ${held} } from '../${ROWS_DIR}/${fileStem}';`,
	];

	const body = `${imports.join('\n')}

export const ${camelName}Collection = createCollection(
\tofEachSession('${name}', (session, andElsewhere) => queryCollectionOptions({
\t\tid: '${plural}',
${INDEXING}
\t\tqueryKey: ['${plural}', session],
\t\tqueryClient,
\t\t// pagination-by-default: the list endpoint returns a Page<T> envelope, so
\t\t// unwrap \`.items\` to seed the collection with rows (the first page). The
\t\t// paged table drives later fetches via the sync-layer useList, and what those
\t\t// and the records opened by id brought stays (andElsewhere); off-page FK
\t\t// resolution hydrates from the full-fetch escape hatch (store/resolvers.ts).
\t\t// async/await (not \`.then\`) so queryCollectionOptions' overload inference
\t\t// keeps \`getKey\`'s \`item\` typed — the .then() form collapses it to unknown.
\t\tqueryFn: async (): globalThis.Promise<${held}[]> => {
\t\t\tconst page = await ${camelName}Api.list();
\t\t\treturn andElsewhere(page.items, queryClient.getQueryData<${held}[]>(['${plural}', session]));
\t\t},
\t\tgetKey: (item) => item.id,
\t})),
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
	const { name } = junction;
	const key = junction.keyColumns.map((prop) => `\${item.${prop}}`).join(':');
	return liveCollectionFile({
		source: `junctions/${name}.yaml`,
		camelName: junction.camelName,
		feed: junction.plural,
		row: junction.className,
		rowsFile: emittedStem(name),
		dateKinds: tableDateKinds(name, ctx, true),
		renamed: renamedColumns(name, ctx, true),
		key: ['// Composite primary key — a junction table carries no surrogate `id`.', `getKey: (item) => \`${key}\`,`],
	});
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
