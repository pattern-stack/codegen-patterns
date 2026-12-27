/**
 * Which entities must stop syncing with one that has to (SYNC-1). "Write `sync: api` on it" alone can lead straight into
 * the next refusal, so a message that says it names every entity that has to change with it:
 *
 * - **its family** (R8): a base and its kinds share one mode, frontend or not;
 * - **whatever reaches it in the browser** (`CrossSyncModeHopError`, `graph-model.ts`): with a frontend, an entity that
 *   syncs may only refer to ones that do. The edges are REL-1's own (`buildRelationGraph`), so an owner's edge to its
 *   parts and a hop through a junction count as they do there.
 *
 * Each of those is changed too, so the same is asked of it, until nothing is added.
 */

import type { RelationGraph } from '../../emitters/relations/build-graph.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { inheritanceChildrenOf, inheritsOf } from '../../schema/inheritance.js';
import type { SyncMode } from '../../schema/sync.js';
import { inBrowser, resolveSync } from './mode.js';

export interface TogetherInput {
	definitions: readonly EntityDefinition[];
	/** The entities that sync now. Only these have anything to change. */
	syncs: (entity: string) => boolean;
	/** With a frontend: REL-1's graph, and which entities the frontend has (`inBrowser`). `null` without one. */
	browser: { graph: RelationGraph; has: (entity: string) => boolean } | null;
}

/** The same of a whole set. `browserGraph`: REL-1's graph, or `null` for a project that emits no frontend. */
export function togetherInput({ definitions }: RelationsEmitContext, projectMode: SyncMode, browserGraph: RelationGraph | null): TogetherInput {
	return {
		definitions: [...definitions.values()],
		syncs: (name) => resolveSync(definitions.get(name)!.entity.sync, projectMode).mode === 'electric',
		browser: browserGraph && { graph: browserGraph, has: (name) => inBrowser(definitions.get(name)!, projectMode) },
	};
}

/** The entities that have to write `sync: api` when `entity` does, itself first, the rest by name. */
export function changedTogether(entity: string, input: TogetherInput): string[] {
	const byName = new Map(input.definitions.map((d) => [d.entity.name, d]));
	const nameOf = new Map(input.definitions.map((d) => [d.entity.plural, d.entity.name]));

	const family = (name: string): string[] => {
		const base = inheritsOf(byName.get(name)!)?.base ?? name;
		return [base, ...inheritanceChildrenOf(base, input.definitions).map((c) => c.name)];
	};
	const reachedFrom = (name: string): string[] => {
		if (input.browser === null || !input.browser.has(name)) return [];
		const table = byName.get(name)!.entity.plural;
		// A junction's own edges are not client-navigable, and it is no entity: `nameOf` has no name for its table.
		return input.browser.graph.tables
			.filter((t) => t.edges.some((e) => e.targetTable === table))
			.flatMap((t) => nameOf.get(t.table) ?? [])
			.filter((source) => input.browser!.has(source));
	};

	const changed = new Set([entity]);
	for (const name of changed) {
		for (const other of [...family(name), ...reachedFrom(name)]) if (input.syncs(other)) changed.add(other);
	}
	changed.delete(entity);
	return [entity, ...[...changed].sort((a, b) => a.localeCompare(b))];
}
