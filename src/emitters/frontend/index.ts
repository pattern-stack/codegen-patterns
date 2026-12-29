/**
 * Frontend emitter — whole-set entry point (ADR-038, FE-2/FE-3).
 *
 * `emitFrontendSet` renders the complete frontend tree from the full entity set
 * in one pass, deterministically (entities are emitted name-sorted). The tree:
 * base files (query-client, config), the REST api client, collections, entity
 * hooks, the store (createStore + resolvers + lookups), field metadata, and the
 * root barrel.
 *
 * No CLI wiring lives here — FE-4 calls `emitFrontendSet` from the `entity new`
 * post-step and `gen-all`.
 */

import type { FrontendEmitContext } from './types';
import { buildClientGraph, type ClientGraph } from './graph-model';
import { emitGraph } from './emit-graph';
import { emitBase } from './emit-base';
import { emitApi } from './emit-api';
import { emitCustomFields } from './emit-custom-fields';
import { emitServer } from './emit-server';
import { emitSession } from './emit-session';
import { emitSessionHolders } from './emit-session-holders';
import { emitWorkspace } from './emit-workspace';
import { emitCollections } from './emit-collections';
import { emitLive } from './emit-live';
import { emitRows } from './emit-rows';
import { emitEntities } from './emit-entities';
import { emitStore } from './emit-store';
import { emitFields } from './emit-fields';
import { emitProviders } from './emit-providers';
import { emitIndex } from './emit-index';
import { writeFile } from './emit-utils';
import { BuiltTree } from './one-name-each';

export type {
	CatalogCategoryConfig,
	FrontendEmitConfig,
	FrontendEmitContext,
	ParsedEntity,
	ProviderCatalogInput,
} from './types';
export { sortEntities } from './types';
export {
	loadFrontendEmitContext,
	loadProviderCatalogInputs,
	mapFrontendEmitConfig,
} from './load-context';
export type {
	FrontendConfigInput,
	LoadFrontendEmitContextResult,
} from './load-context';
export { generatedBanner, withBanner } from './emit-utils';
export { FRONTEND_EMITTED_DEPS } from './deps';
export type { FrontendEmittedDeps } from './deps';
export {
	buildQueryClientFile,
	buildConfigFile,
	emitBase,
} from './emit-base';
export {
	buildClientFile,
	buildEntityApiFile,
	buildApiIndexFile,
	emitApi,
} from './emit-api';
export { buildServerFile, emitServer, SERVER_MODULE } from './emit-server';
export { buildSessionFile, emitSession, SESSION_MODULE } from './emit-session';
export { buildSessionHoldersFile, emitSessionHolders, SESSION_HOLDERS_MODULE } from './emit-session-holders';
export { buildWorkspaceFile, emitWorkspace, WORKSPACE_MODULE } from './emit-workspace';
export {
	buildCollectionFile,
	buildCollectionsIndexFile,
	emitCollections,
} from './emit-collections';
export { buildLiveFile, emitLive, FEED_DATES, LIVE_MODULE, liveFeeds } from './emit-live';
export { buildEntityRowsFile, clientRowTypes, emitRows, lookupType, projectRows, ROWS_DIR } from './emit-rows';
export {
	buildEntityHooksFile,
	buildEntitiesIndexFile,
	emitEntities,
} from './emit-entities';
export {
	buildStoreIndexFile,
	buildResolversFile,
	buildLookupsFile,
	buildStoreModuleIndexFile,
	resolvableRels,
	emitStore,
} from './emit-store';
export {
	buildFieldMetaTypeFile,
	buildEntityFieldsFile,
	buildFieldsIndexFile,
	emitFields,
} from './emit-fields';
export {
	buildProvidersFile,
	emitProviders,
} from './emit-providers';
export {
	buildRootIndexFile,
	buildVersionPairingComment,
	emitIndex,
} from './emit-index';
export {
	buildClientGraph,
	junctionCollectionEntry,
	accessorNodes,
} from './graph-model';
export type {
	ClientGraph,
	ClientGraphNode,
	ClientRelation,
	JunctionCollectionEntry,
} from './graph-model';
export {
	buildGraphFile,
	buildEntityGraphFile,
	buildGraphIndexFile,
	emitGraph,
	GRAPH_DIR,
	GRAPH_FILE,
	ReservedRelationAliasError,
} from './emit-graph';
export type { EmitGraphResult } from './emit-graph';
export {
	DEFAULT_TEXTAREA_THRESHOLD,
	deriveFieldMeta,
	formatLabel,
	inferUiType,
	inferUiImportance,
	isEntityRefField,
} from './field-meta';
export type {
	DerivedFieldMeta,
	FieldImportance,
	FieldType,
	InferenceOptions,
} from './field-meta';

/** What `emitFrontendSetWithGraph` wrote (or, on a dry run, planned), and the graph its warnings are read from. */
export interface EmitFrontendSetResult {
	written: string[];
	graph: ClientGraph | null;
}

/**
 * Emit the full frontend set into `outDir`. Returns every written path in a
 * deterministic order, and the client graph — the CLI surfaces its warnings and
 * deferrals. Re-running with the same context produces byte-identical output.
 * Every file is built before the first is written, so a set that is refused leaves nothing behind. `dryRun` writes none.
 *
 * The client relation graph is built ONCE, before anything is written, and
 * threaded through every step that needs it. Two reasons it has to be first:
 * the cross-mode check throws (FE-REL §4.4), so a set with an unbuildable hop
 * must fail before a partial tree lands on disk; and the junction collections
 * `emit-collections` writes are the ones `graph/` imports, so both steps have
 * to be looking at the same projection.
 */
export function emitFrontendSetWithGraph(
	ctx: FrontendEmitContext,
	outDir: string,
	opts: { dryRun?: boolean } = {},
): EmitFrontendSetResult {
	const tree = new BuiltTree();
	const write = tree.add;
	const graph: ClientGraph | null = ctx.definitions ? buildClientGraph(ctx) : null;
	const graphResult = emitGraph(ctx, outDir, graph, write);
	const live = emitLive(ctx, outDir, graph, write);
	const rows = emitRows(ctx, outDir, graph, write);
	const customFields = emitCustomFields(ctx, outDir, write);
	const written = [
		...rows,
		...emitBase(ctx, outDir, write),
		...emitWorkspace(ctx, outDir, write),
		...emitServer(ctx, outDir, write),
		...emitSession(ctx, outDir, write),
		...emitSessionHolders(ctx, outDir, write),
		...emitApi(ctx, outDir, write),
		...customFields,
		...live,
		...emitCollections(ctx, outDir, graph, write),
		...emitEntities(ctx, outDir, write),
		...emitStore(ctx, outDir, write),
		...emitFields(ctx, outDir, write),
		...emitProviders(ctx, outDir, write),
		...graphResult.written,
		...emitIndex(ctx, outDir, { graph: graphResult.written.length > 0, live: live.length > 0, rows: rows.length > 0, customFields: customFields.length > 0 }, write),
	];
	tree.writeWith(opts.dryRun ? null : writeFile);
	return { written, graph };
}

/** {@link emitFrontendSetWithGraph}, for a caller that reads only the paths. */
export function emitFrontendSet(ctx: FrontendEmitContext, outDir: string): string[] {
	return emitFrontendSetWithGraph(ctx, outDir).written;
}
